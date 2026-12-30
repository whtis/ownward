package ai.ownward.app.ui

import ai.ownward.app.R
import ai.ownward.app.data.AssistantState
import ai.ownward.app.data.OwnwardClient
import ai.ownward.app.data.RecentSession
import ai.ownward.app.data.SearchHit
import ai.ownward.app.data.SessionArchiveResult
import ai.ownward.app.ui.theme.ownwardColors
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Add
import androidx.compose.material.icons.filled.MoreHoriz
import androidx.compose.material.icons.filled.PushPin
import androidx.compose.material.icons.outlined.Forum
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

/** 生命周期由 MainShell 的服务器配置决定。进详情时停止轮询，返回先用上次的列表恢复滚动位置。 */
internal class ChatInboxState(val client: OwnwardClient) {
    val work = WorkListState(client)
    var request by mutableStateOf<Pair<String, Boolean>?>(null)
    var assistant by mutableStateOf<AssistantState?>(null)
    var assistantError by mutableStateOf<String?>(null)
    var recent by mutableStateOf<List<RecentSession>>(emptyList())
    var recentError by mutableStateOf<String?>(null)
    var archived by mutableStateOf<List<RecentSession>>(emptyList())
    var archiveError by mutableStateOf<String?>(null)
    var results by mutableStateOf<Pair<ChatSearch, List<SearchHit>>?>(null)
    var searchError by mutableStateOf<Pair<ChatSearch, String>?>(null)

    suspend fun refreshAssistant() {
        try {
            assistant = client.assistant()
            assistantError = null
        } catch (e: Exception) {
            if (e is CancellationException) throw e
            assistantError = e.message ?: tr("主助手暂时不可用", "Assistant unavailable")
        }
    }

    suspend fun refreshRecent(history: Boolean) {
        try {
            val rows = client.recentSessions(archived = history)
            if (history) {
                archived = rows
                archiveError = null
            } else {
                recent = rows
                recentError = null
            }
        } catch (e: Exception) {
            if (e is CancellationException) throw e
            val error = e.message ?: tr("无法载入历史会话", "Couldn't load chat history")
            if (history) archiveError = error else recentError = error
        }
    }

    suspend fun search(key: ChatSearch) {
        searchError = null
        if (key.query.isNotEmpty()) delay(280)
        try {
            val response = client.searchSessions(key.query, limit = 100, history = true, scope = key.scope.searchScope)
            if (!response.ok) error(tr("检索失败", "Search failed"))
            results = key to response.hits
        } catch (e: Exception) {
            if (e is CancellationException) throw e
            searchError = key to (e.message ?: tr("检索失败", "Search failed"))
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun ChatInboxScreen(
    state: ChatInboxState,
    onConsult: (String) -> Unit,
    pendingSessionIds: List<String>,
    onNew: () -> Unit,
    onOpen: (String) -> Unit,
) {
    val client = state.client
    val work = state.work
    var scope by rememberSaveable { mutableStateOf(ChatScope.ALL) }
    var query by rememberSaveable { mutableStateOf("") }
    val q = query.trim()
    val withHistory = scope == ChatScope.ARCHIVED || q.isNotEmpty()
    val focus = LocalFocusManager.current
    val list = rememberLazyListState()
    val jobs = rememberCoroutineScope()
    val snackbar = remember { SnackbarHostState() }
    var menu by remember { mutableStateOf<ChatRow?>(null) }
    var refreshing by remember { mutableStateOf(false) }
    var historyLoading by remember { mutableStateOf(false) }
    var searching by remember { mutableStateOf(false) }
    var revision by remember { mutableIntStateOf(0) }
    var openingRoom by remember { mutableStateOf(false) }
    var mutating by remember { mutableStateOf<Set<String>>(emptySet()) }

    WorkListEffects(work)
    Poller(key = state) {
        state.refreshAssistant()
        if (state.assistant?.busy?.isNotEmpty() == true || visibleTurnControls(state.assistant).isNotEmpty()) 2_500L else 10_000L
    }
    Poller(key = "chat-recent") { state.refreshRecent(false); 30_000L }
    LaunchedEffect(state, withHistory, revision) {
        historyLoading = withHistory
        if (withHistory) state.refreshRecent(true)
        historyLoading = false
    }
    val search = if (withHistory) ChatSearch(q, scope) else null
    LaunchedEffect(state, search, revision) {
        searching = search != null
        if (search != null) state.search(search)
        searching = false
    }
    val hits = state.results?.takeIf { it.first == search }?.second.orEmpty()
    val items = work.payload?.items.orEmpty()
    val assistant = state.assistant
    val rows = remember(assistant, items, state.recent, state.archived, hits, work.pinned, scope, q, pendingSessionIds, work.assistantName) {
        chatRows(assistant, items, state.recent, if (withHistory) state.archived else emptyList(), hits,
            work.pinned, scope, q, pendingSessionIds, work.assistantName)
    }
    var picked by remember(scope, q) { mutableStateOf<Set<String>?>(null) }
    var batchBusy by remember { mutableStateOf(false) }
    val choosing = picked != null
    val chosen = rows.filter { !it.archived && it.id in picked.orEmpty() }
    val batch = remember(items, chosen, pendingSessionIds) {
        if (chosen.isEmpty()) ChatBatch(emptyList(), emptyList()) else chatBatch(items, chosen, pendingSessionIds)
    }
    val controls = remember(assistant) { chatControls(assistant, null) }
    val otherConsults = remember(assistant) { activityByThread(assistant).other }
    val error = listOfNotNull(
        state.assistantError?.let { tr("主助手加载失败", "Assistant unavailable") + " · " + it },
        work.error, state.recentError,
        state.searchError?.takeIf { it.first == search }?.second?.let { tr("历史检索失败", "History search failed") + " · " + it },
        state.archiveError?.takeIf { withHistory }?.let { tr("归档加载失败", "Archive unavailable") + " · " + it },
    ).firstOrNull().orEmpty()
    fun changeFilter(nextQuery: String, nextScope: ChatScope) {
        query = nextQuery
        scope = nextScope
        jobs.launch { list.scrollToItem(0) }
    }
    fun refresh() {
        if (refreshing) return
        refreshing = true
        revision++
        jobs.launch {
            try {
                kotlinx.coroutines.coroutineScope {
                    launch { state.refreshAssistant() }
                    launch { work.refresh() }
                    launch { state.refreshRecent(false) }
                }
            } finally { refreshing = false }
        }
    }
    fun runBatch(archive: Boolean) {
        val ids = if (archive) batch.archiveIds else batch.readIds
        if (batchBusy || ids.isEmpty()) return
        val limit = if (archive) 200 else 500
        if (ids.size > limit) {
            jobs.launch { snackbar.showSnackbar(tr("一次最多处理 $limit 个会话", "Select at most $limit chats")) }
            return
        }
        batchBusy = true
        jobs.launch {
            try {
                val receipt = if (archive) client.archiveSelected(ids) else null
                val changed = if (receipt != null) {
                    if (!receipt.ok) error(receipt.msg)
                    receipt.ids
                } else {
                    val result = client.workItemsSeenAll(ids, includeAutomated = false)
                    if (!result.ok) error(result.msg)
                    result.marked
                }.intersect(ids.toSet()).toList()
                if (changed.isNotEmpty()) picked = null
                state.results = null
                refresh()
                val count = changed.size
                val skipped = chosen.size - count
                val message = if (archive) tr("已归档 $count 个会话，跳过 $skipped 个", "Archived $count, skipped $skipped")
                    else tr("已读 $count 个会话，跳过 $skipped 个", "Marked $count read, skipped $skipped")
                val action = snackbar.showSnackbar(message, if (count > 0) tr("撤销", "Undo") else null, duration = SnackbarDuration.Short)
                if (action == SnackbarResult.ActionPerformed && changed.isNotEmpty()) {
                    if (receipt != null) {
                        val restored = client.archiveSelected(changed, undo = receipt)
                        if (!restored.ok || !restored.ids.containsAll(changed)) error(restored.msg)
                    } else {
                        val restored = client.workItemsUnread(changed)
                        if (!restored.ok) error(restored.msg)
                    }
                    state.results = null
                    refresh()
                }
            } catch (e: Exception) {
                if (e is CancellationException) throw e
                refresh()
                snackbar.showSnackbar(e.message?.takeIf { it.isNotBlank() } ?: tr("操作失败", "Action failed"))
            } finally { batchBusy = false }
        }
    }
    fun open(row: ChatRow) {
        if (openingRoom) return
        focus.clearFocus()
        if (!row.room) {
            onOpen(row.destination)
            return
        }
        openingRoom = true
        jobs.launch {
            try {
                val id = row.item?.links?.sessionId?.takeIf { it.isNotBlank() && !it.startsWith("room:") }
                    ?: client.workItemDetail(row.id).item?.id
                if (id.isNullOrBlank() || id.startsWith("room:")) {
                    snackbar.showSnackbar(tr("协作室还没有可打开的任务", "This room has no task to open yet"))
                } else onOpen(id)
            } catch (e: Exception) {
                if (e is CancellationException) throw e
                snackbar.showSnackbar(e.message ?: tr("无法打开协作室", "Couldn't open room"))
            } finally { openingRoom = false }
        }
    }
    fun setArchived(row: ChatRow, archived: Boolean, undo: SessionArchiveResult? = null) {
        if (row.sessionId in mutating || (archived && !row.canArchive)) return
        mutating = mutating + row.sessionId
        jobs.launch {
            try {
                val res = if (row.assistant) client.assistantArchive(askKeyOf(row.id), archived, undo)
                    else client.archiveSessions(listOf(row.sessionId), restore = !archived)
                if (!res.ok) error(res.msg.ifBlank { tr("操作失败", "Action failed") })
                state.results = null
                state.archived = state.archived.filterNot { it.id == row.sessionId }
                refresh()
                if (archived) {
                    val result = snackbar.showSnackbar(tr("已归档", "Archived"), tr("撤销", "Undo"), duration = SnackbarDuration.Short)
                    if (result == SnackbarResult.ActionPerformed) {
                        mutating = mutating - row.sessionId
                        setArchived(row, false, undo = res)
                    }
                } else snackbar.showSnackbar(tr("已恢复会话", "Chat restored"))
            } catch (e: Exception) {
                if (e is CancellationException) throw e
                snackbar.showSnackbar(e.message ?: tr("操作失败", "Action failed"))
            } finally { mutating = mutating - row.sessionId }
        }
    }
    LaunchedEffect(state.request) {
        val request = state.request ?: return@LaunchedEffect
        changeFilter(request.first, if (request.second) ChatScope.ARCHIVED else ChatScope.ALL)
        state.request = null
    }
    BackHandler(enabled = query.isNotEmpty()) {
        focus.clearFocus()
        changeFilter("", scope)
    }
    BackHandler(enabled = choosing) { if (!batchBusy) picked = null }
    Scaffold(
        containerColor = ownwardColors.Bg,
        contentWindowInsets = WindowInsets.statusBars,
        snackbarHost = { SnackbarHost(snackbar, Modifier.padding(bottom = LocalBottomBarPadding.current)) },
        topBar = {
            Column(Modifier.fillMaxWidth().statusBarsPadding().padding(horizontal = 16.dp)) {
                if (choosing) {
                    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                        Text(tr("已选 ${chosen.size} 个会话", "${chosen.size} selected"), modifier = Modifier.weight(1f))
                        TextButton(enabled = !batchBusy, onClick = { picked = null }) { Text(tr("取消", "Cancel")) }
                    }
                    Row(Modifier.fillMaxWidth().horizontalScroll(rememberScrollState())) {
                        TextButton(enabled = !batchBusy && chosen.isNotEmpty() && work.payload != null, onClick = {
                            if (batch.archiveIds.isEmpty()) jobs.launch {
                                snackbar.showSnackbar(tr("已跳过进行中、待处理、子任务或长期会话", "Skipped active, pending, child or persistent chats"))
                            } else runBatch(true)
                        }) { Text(tr("归档", "Archive")) }
                        TextButton(enabled = !batchBusy && batch.readIds.isNotEmpty(), onClick = { runBatch(false) }) {
                            Text(tr("标为已读", "Mark read"))
                        }
                        TextButton(enabled = !batchBusy && chosen.size >= 2, onClick = {
                            val draft = chatConsultDraft(chosen)
                            if (draft == null) jobs.launch { snackbar.showSnackbar(tr("摘要太长，请少选几个会话", "Summary too long. Select fewer chats.")) }
                            else { picked = null; onConsult(draft) }
                        }) { Text(tr("一起问", "Ask together")) }
                    }
                } else {
                    Row(Modifier.fillMaxWidth().heightIn(min = 64.dp), verticalAlignment = Alignment.CenterVertically) {
                        Text(tr("会话", "Chats"), style = MaterialTheme.typography.headlineSmall,
                            fontWeight = FontWeight.Bold, modifier = Modifier.weight(1f))
                        if (scope != ChatScope.ARCHIVED) {
                            TextButton(enabled = !batchBusy && mutating.isEmpty() && rows.any { !it.archived },
                                onClick = { focus.clearFocus(); picked = emptySet() }) { Text(tr("多选", "Select")) }
                        }
                        IconButton(onClick = { focus.clearFocus(); onNew() }) {
                            Box(Modifier.size(38.dp).background(ownwardColors.Accent, CircleShape), contentAlignment = Alignment.Center) {
                                Icon(Icons.Filled.Add, tr("新建会话", "New chat"), tint = MaterialTheme.colorScheme.onPrimary)
                            }
                        }
                    }
                    SearchField(
                        query, { changeFilter(it, scope) }, { changeFilter("", scope); focus.clearFocus() },
                        modifier = Modifier.fillMaxWidth(),
                        placeholder = tr("搜索会话、角色、项目或消息", "Search chats, roles, projects or messages"),
                        persistent = true,
                    )
                    Row(Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()).selectableGroup(),
                        horizontalArrangement = Arrangement.spacedBy(24.dp)) {
                        ChatScope.entries.forEach { tab ->
                            val selected = scope == tab
                            Column(
                                Modifier.heightIn(min = 50.dp).widthIn(min = 44.dp)
                                    .selectable(selected, role = Role.Tab) { focus.clearFocus(); changeFilter(query, tab) },
                                horizontalAlignment = Alignment.CenterHorizontally,
                            ) {
                                Text(tab.label, style = MaterialTheme.typography.bodyMedium,
                                    fontWeight = if (selected) FontWeight.Bold else FontWeight.Normal,
                                    color = if (selected) ownwardColors.Accent else ownwardColors.TextDim,
                                    modifier = Modifier.padding(top = 14.dp, bottom = 11.dp))
                                if (selected) Box(Modifier.width(26.dp).height(3.dp).background(ownwardColors.Accent, CircleShape))
                            }
                        }
                    }
                }
            }
        },
    ) { padding ->
        androidx.compose.material3.pulltorefresh.PullToRefreshBox(
            isRefreshing = refreshing, onRefresh = ::refresh,
            modifier = Modifier.fillMaxSize().padding(top = padding.calculateTopPadding()).imePadding(),
        ) {
            LazyColumn(
                Modifier.fillMaxSize().hazeContent(), state = list,
                contentPadding = PaddingValues(bottom = LocalBottomBarPadding.current + 16.dp),
            ) {
                if (error.isNotEmpty()) item("error") {
                    ErrorBanner(error)
                    TextButton(onClick = ::refresh, modifier = Modifier.padding(start = 12.dp)) { Text(tr("重试", "Retry")) }
                }
                if (!choosing && !withHistory && scope != ChatScope.ROLE) {
                    assistant?.breaker?.let { item("breaker") { AssistantBreakerBanner(it) } }
                    if (controls.isNotEmpty()) item("controls") {
                        ThreadControls(client, assistant, controls, snackbar) { state.refreshAssistant() }
                    }
                    if (otherConsults.isNotEmpty()) item("consults") {
                        Box(Modifier.padding(horizontal = 16.dp, vertical = 6.dp)) { ConsultCard(otherConsults, other = true) }
                    }
                }
                if (rows.isEmpty() && error.isEmpty()) {
                    val loading = searching || historyLoading || assistant == null || work.payload == null
                    if (loading) items(4) { ChatSkeleton() }
                    else item("empty") {
                        Column(Modifier.fillMaxWidth().padding(32.dp), horizontalAlignment = Alignment.CenterHorizontally,
                            verticalArrangement = Arrangement.spacedBy(10.dp)) {
                            Icon(Icons.Outlined.Forum, null, tint = ownwardColors.TextDim, modifier = Modifier.size(32.dp))
                            Text(when {
                                q.isNotEmpty() -> tr("没有匹配的会话", "No matching chats")
                                scope == ChatScope.ARCHIVED -> tr("暂无归档会话", "No archived chats")
                                else -> tr("还没有会话", "No chats yet")
                            }, style = MaterialTheme.typography.titleMedium)
                            if (q.isNotEmpty()) TextButton(onClick = { changeFilter("", scope) }) { Text(tr("清空搜索", "Clear search")) }
                            else if (scope != ChatScope.ARCHIVED) TextButton(onClick = onNew) { Text(tr("新建会话", "New chat")) }
                        }
                    }
                }
                items(rows, key = { "chat-${it.id}" }) { row ->
                    InboxRow(row, work.timezone, checked = picked?.contains(row.id), enabled = !choosing || (!row.archived && !batchBusy),
                        onClick = {
                            val ids = picked
                            if (ids == null) open(row)
                            else if (!row.archived && !batchBusy) picked = if (row.id in ids) ids - row.id else ids + row.id
                        },
                        onMenu = if (!choosing && !batchBusy && row.sessionId !in mutating &&
                            (row.archived || (work.payload != null && row.canArchive) || row.item?.let(::pinRefOfItem) != null))
                            ({ menu = row }) else null)
                }
                if (rows.isNotEmpty() && searching) item("searching") {
                    SectionHeader(tr("正在查找历史记录…", "Searching history…"))
                }
            }
            HorizontalDivider(color = ownwardColors.OutlineFaint)
        }
    }
    menu?.let { row ->
        ModalBottomSheet(onDismissRequest = { menu = null }) {
            Column(Modifier.navigationBarsPadding().fillMaxWidth().padding(bottom = 16.dp)) {
                SectionHeader(row.title)
                if (row.archived) {
                    TextButton(onClick = { menu = null; setArchived(row, false) }, modifier = Modifier.fillMaxWidth()) {
                        Text(tr("恢复会话", "Restore chat"))
                    }
                } else {
                    row.item?.takeIf { pinRefOfItem(it) != null }?.let { item ->
                        TextButton(onClick = { menu = null; jobs.launch { work.togglePin(item) } }, modifier = Modifier.fillMaxWidth()) {
                            Text(if (row.pinTime != null) tr("取消置顶", "Unpin") else tr("置顶会话", "Pin chat"))
                        }
                    }
                    if (work.payload != null && row.canArchive) {
                        TextButton(onClick = { menu = null; setArchived(row, true) }, modifier = Modifier.fillMaxWidth()) {
                            Text(tr("归档会话", "Archive chat"))
                        }
                    }
                }
            }
        }
    }
}

@OptIn(androidx.compose.foundation.ExperimentalFoundationApi::class)
@Composable
private fun InboxRow(row: ChatRow, timezone: String?, checked: Boolean?, enabled: Boolean, onClick: () -> Unit, onMenu: (() -> Unit)?) {
    val palette = ownwardColors
    val whenLabel = chatTimeLabel(row.lastAt, System.currentTimeMillis(), timezone)
    val sender = row.sender.trim()
    val actions = if (checked != null) Modifier.toggleable(checked, enabled, Role.Checkbox) { onClick() }
        else if (onMenu != null) Modifier.combinedClickable(onClick = onClick, onLongClick = onMenu)
        else Modifier.clickable(onClick = onClick)
    Column(Modifier.fillMaxWidth().then(actions)) {
        Row(Modifier.fillMaxWidth().padding(start = 16.dp, end = 12.dp, top = 10.dp, bottom = 10.dp),
            verticalAlignment = Alignment.CenterVertically) {
            if (checked != null) {
                Checkbox(checked, onCheckedChange = null, enabled = enabled, modifier = Modifier.size(44.dp))
            } else if (row.assistant) {
                Image(painterResource(R.drawable.achai_avatar), null, contentScale = ContentScale.Crop,
                    modifier = Modifier.size(44.dp).clip(RoundedCornerShape(14.dp)))
            } else {
                val first = if (sender.isEmpty()) "?" else String(Character.toChars(sender.codePointAt(0))).uppercase()
                val tone = hexColor(row.item?.let(::itemColor) ?: roleColor(sender))
                Box(Modifier.size(44.dp).background(tone.copy(alpha = 0.14f), CircleShape), contentAlignment = Alignment.Center) {
                    Text(first, style = MaterialTheme.typography.titleMedium, color = palette.Text)
                }
            }
            Spacer(Modifier.width(12.dp))
            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(3.dp)) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Text(row.title, style = MaterialTheme.typography.bodyLarge,
                        fontWeight = if (row.unread) FontWeight.Bold else FontWeight.SemiBold,
                        maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f))
                    Text(whenLabel, style = MaterialTheme.typography.labelMedium, color = palette.TextDim,
                        modifier = Modifier.padding(start = 8.dp, end = 4.dp))
                }
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                        if (row.preview.isNotBlank() && row.preview != row.title) Text(row.preview,
                            style = MaterialTheme.typography.bodySmall, color = palette.TextSecondary,
                            maxLines = 1, overflow = TextOverflow.Ellipsis)
                        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(5.dp)) {
                            if (row.pinTime != null) Icon(Icons.Filled.PushPin, tr("已置顶", "Pinned"), Modifier.size(14.dp), tint = palette.TextDim)
                            Text(sender, style = MaterialTheme.typography.labelMedium, color = palette.TextDim,
                                maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f, fill = false))
                            val status = row.status
                            if (row.archived) Text(tr("已归档", "Archived"), style = MaterialTheme.typography.labelMedium, color = palette.TextDim)
                            else if (status != null) Text(status.label, style = MaterialTheme.typography.labelMedium,
                                color = when (status.key) { "bad" -> palette.Danger; "run" -> palette.Accent; else -> palette.Warn },
                                maxLines = 1, overflow = TextOverflow.Ellipsis)
                        }
                    }
                    if (row.unread) {
                        val unread = tr("未读", "Unread")
                        if (row.unreadCount != null && row.unreadCount > 0) {
                            Badge(containerColor = palette.Accent, contentColor = MaterialTheme.colorScheme.onPrimary) {
                                Text(if (row.unreadCount > 99) "99+" else row.unreadCount.toString())
                            }
                        } else StatusDot(palette.Accent, Modifier.padding(horizontal = 4.dp).semantics { contentDescription = unread })
                    }
                    if (onMenu != null) IconButton(onClick = onMenu) {
                        Icon(Icons.Filled.MoreHoriz, tr("会话操作", "Chat options"), tint = palette.TextDim, modifier = Modifier.size(20.dp))
                    }
                }
            }
        }
        HorizontalDivider(Modifier.padding(start = 72.dp), color = palette.OutlineFaint)
    }
}

@Composable
private fun ChatSkeleton() {
    Row(Modifier.fillMaxWidth().padding(16.dp), verticalAlignment = Alignment.CenterVertically) {
        Box(Modifier.size(44.dp).background(ownwardColors.Surface2, CircleShape))
        Spacer(Modifier.width(12.dp))
        Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
            Box(Modifier.fillMaxWidth(.55f).height(14.dp).background(ownwardColors.Surface2, CircleShape))
            Box(Modifier.fillMaxWidth(.8f).height(12.dp).background(ownwardColors.Surface2, CircleShape))
        }
    }
}
