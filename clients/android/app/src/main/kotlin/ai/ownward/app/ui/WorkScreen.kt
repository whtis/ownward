package ai.ownward.app.ui

import ai.ownward.app.data.OwnwardClient
import ai.ownward.app.data.RecentSession
import ai.ownward.app.data.SearchHit
import ai.ownward.app.ui.theme.ownwardColors
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBars
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Add
import androidx.compose.material.icons.filled.Search
import androidx.compose.material.icons.outlined.Archive
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.FilterChip
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Scaffold
import androidx.compose.material3.SnackbarDuration
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.SnackbarResult
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBar
import androidx.compose.material3.TopAppBarDefaults
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun WorkScreen(
    client: OwnwardClient,
    onOpenTask: (String) -> Unit,
    onNewTask: () -> Unit,
    onOpenThread: (taskId: String, threadIndex: Int) -> Unit = { id, _ -> onOpenTask(id) },
    onOpenAssistant: (askKey: String) -> Unit = {},
    pendingSessionIds: List<String> = emptyList(),
    pendingRequestedAt: Map<String, Long> = emptyMap(),
    highlightId: String? = null,
    onHighlightShown: () -> Unit = {},
) {
    val work = remember(client) { WorkListState(client) }
    var sourceRaw by rememberSaveable { mutableStateOf(WorkSourceFilter.HAND.raw) }
    val source = WorkSourceFilter.from(sourceRaw)
    var attentionFilterRaw by rememberSaveable { mutableStateOf(WorkAttentionFilter.ALL.raw) }
    val attentionFilter = WorkAttentionFilter.from(attentionFilterRaw)
    var roleFilter by rememberSaveable { mutableStateOf("") }
    var roleMenuOpen by remember { mutableStateOf(false) }
    var expandedSeen by remember { mutableStateOf(setOf<String>()) }
    var expandedSubtasks by remember { mutableStateOf(mapOf<String, Boolean>()) }
    var expandedPinned by remember { mutableStateOf(false) }
    var menuEntry by remember { mutableStateOf<Pair<ai.ownward.app.data.WorkItem, MobileRowSignal>?>(null) }
    var askItem by remember { mutableStateOf<ai.ownward.app.data.WorkItem?>(null) }
    var showArchivedDialog by remember { mutableStateOf(false) }
    var recent by remember { mutableStateOf<List<RecentSession>>(emptyList()) }
    var searchHits by remember { mutableStateOf<List<SearchHit>>(emptyList()) }
    var searchingArchive by remember { mutableStateOf(false) }
    var searching by remember { mutableStateOf(false) }
    var query by rememberSaveable { mutableStateOf("") }
    val snackbar = remember { SnackbarHostState() }
    val scope = rememberCoroutineScope()
    val uriHandler = LocalUriHandler.current
    val keyboard = LocalSoftwareKeyboardController.current

    WorkListEffects(work)

    val highlightVisible = highlightId?.isNotEmpty() == true && work.payload?.items?.any { it.id == highlightId } == true
    LaunchedEffect(highlightVisible, highlightId) {
        if (highlightId == null) return@LaunchedEffect
        if (highlightVisible || highlightId.isEmpty()) {
            delay(if (highlightVisible) 6000 else 0)
            onHighlightShown()
        }
    }

    val q = query.trim()
    LaunchedEffect(q.isNotEmpty()) {
        if (q.isNotEmpty() && recent.isEmpty()) {
            runCatching { client.recentSessions() }.onSuccess { recent = it }
        }
    }
    LaunchedEffect(q) {
        if (q.length < 2) {
            searchHits = emptyList()
            searchingArchive = false
            return@LaunchedEffect
        }
        searchingArchive = true
        delay(250)
        try {
            val res = client.searchSessions(q, 30)
            searchHits = if (res.ok) res.hits else emptyList()
        } catch (e: Exception) {
            if (e is CancellationException) throw e
            searchHits = emptyList()
        } finally {
            searchingArchive = false
        }
    }

    val items = work.payload?.items.orEmpty()
    val archivedCount = work.payload?.archivedCount ?: 0
    val roles = remember(items) { items.filter { !isPrWorkItem(it) }.map(::whoName).filter { it.isNotEmpty() }.distinct().sorted() }
    val pendingCount = remember(items, pendingSessionIds, q, roleFilter) {
        countMobilePendingAttention(items, pendingSessionIds, q, roleFilter)
    }
    val plainUnreadCount = remember(items, pendingSessionIds, source, q, roleFilter) {
        countMobilePlainUnread(items, pendingSessionIds, source, q, roleFilter)
    }
    val plainUnreadIds = remember(items, pendingSessionIds, source, q, roleFilter) {
        mobilePlainUnreadIds(items, pendingSessionIds, source, q, roleFilter)
    }
    val groups = remember(items, recent, pendingSessionIds, source, q, roleFilter, work.pinned, pendingRequestedAt, attentionFilter) {
        v4WorkSections(items, recent, pendingSessionIds, source, q, roleFilter, work.pinned, pendingRequestedAt, attentionFilter)
    }
    val displayedIds = remember(groups) {
        buildSet {
            for (g in groups) {
                for (it in g.items) { add(it.id); if (it.links.sessionId.isNotEmpty()) add(it.links.sessionId) }
                for (it in g.seen) { add(it.id); if (it.links.sessionId.isNotEmpty()) add(it.links.sessionId) }
                for (kids in g.childrenByRoot.values) {
                    for (k in kids) { add(k.id); if (k.links.sessionId.isNotEmpty()) add(k.links.sessionId) }
                }
            }
        }
    }
    val extraHits = remember(q, searchHits, displayedIds) {
        if (q.length >= 2) searchHits.filter { it.taskId !in displayedIds } else emptyList()
    }

    fun triggerMarkAllRead(targetIds: List<String>) {
        if (targetIds.isEmpty()) return
        scope.launch {
            val res = work.markAllPlainUnread(targetIds, includeAutomated = source != WorkSourceFilter.HAND) ?: return@launch
            val (marked, preserved) = res
            val msg = when {
                marked.isNotEmpty() && preserved > 0 -> tr("已将 ${marked.size} 项标为已读，保留 $preserved 项待处理", "Marked ${marked.size} read, kept $preserved needing action")
                marked.isNotEmpty() -> tr("已将 ${marked.size} 项标为已读", "Marked ${marked.size} read")
                preserved > 0 -> tr("暂无普通未读项，已保留 $preserved 项待处理", "No plain unread items; kept $preserved needing action")
                else -> return@launch
            }
            val action = snackbar.showSnackbar(
                message = msg,
                actionLabel = if (marked.isNotEmpty()) tr("撤销", "Undo") else null,
                duration = SnackbarDuration.Short,
            )
            if (action == SnackbarResult.ActionPerformed && marked.isNotEmpty()) {
                work.markUnread(marked)
            }
        }
    }

    fun open(go: () -> Unit) {
        keyboard?.hide()
        go()
    }

    Scaffold(
        containerColor = MaterialTheme.colorScheme.background,
        contentWindowInsets = WindowInsets.statusBars,
        snackbarHost = { SnackbarHost(snackbar, modifier = Modifier.padding(bottom = LocalBottomBarPadding.current)) },
        topBar = {
            TopAppBar(
                title = {
                    if (searching) SearchField(
                        value = query,
                        onValueChange = { query = it },
                        onClose = { searching = false; query = "" },
                        placeholder = tr("搜索标题、角色、项目或已归档会话", "Search titles, roles, projects or archived"),
                        modifier = Modifier.fillMaxWidth(),
                    ) else Text(tr("事项", "Work"), fontWeight = FontWeight.Bold)
                },
                actions = {
                    if (!searching) {
                        if (plainUnreadIds.isNotEmpty()) {
                            TextButton(onClick = { triggerMarkAllRead(plainUnreadIds) }) {
                                Text(tr("全部已读", "Read all"), style = MaterialTheme.typography.labelMedium)
                            }
                        }
                        RoundIconButton(Icons.Filled.Add, tr("新建", "New")) { onNewTask() }
                        RoundIconButton(Icons.Filled.Search, tr("搜索", "Search")) { searching = true }
                        Spacer(Modifier.width(8.dp))
                    }
                },
                modifier = Modifier.glassBar(),
                colors = TopAppBarDefaults.topAppBarColors(containerColor = Color.Transparent),
            )
        },
    ) { padding ->
        LazyColumn(
            Modifier.fillMaxSize().hazeContent(),
            contentPadding = PaddingValues(
                top = padding.calculateTopPadding() + 4.dp,
                bottom = LocalBottomBarPadding.current + 16.dp,
            ),
        ) {
            item(key = "v4-source-filter") {
                Row(
                    Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()).padding(horizontal = 16.dp, vertical = 4.dp),
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    FilterChip(
                        selected = attentionFilter == WorkAttentionFilter.PENDING,
                        onClick = {
                            attentionFilterRaw = if (attentionFilter == WorkAttentionFilter.PENDING) WorkAttentionFilter.ALL.raw else WorkAttentionFilter.PENDING.raw
                        },
                        label = { Text(tr("待处理 $pendingCount", "Action $pendingCount")) },
                        leadingIcon = if (attentionFilter != WorkAttentionFilter.PENDING && pendingCount > 0) {
                            { Box(Modifier.size(6.dp).background(ownwardColors.Warn, CircleShape)) }
                        } else null,
                    )
                    FilterChip(
                        selected = attentionFilter == WorkAttentionFilter.UNREAD,
                        onClick = {
                            attentionFilterRaw = if (attentionFilter == WorkAttentionFilter.UNREAD) WorkAttentionFilter.ALL.raw else WorkAttentionFilter.UNREAD.raw
                        },
                        label = { Text(tr("未读 $plainUnreadCount", "Unread $plainUnreadCount")) },
                        leadingIcon = if (attentionFilter != WorkAttentionFilter.UNREAD && plainUnreadCount > 0) {
                            { Box(Modifier.size(6.dp).background(ownwardColors.Accent, CircleShape)) }
                        } else null,
                    )
                    WorkSourceFilter.entries.forEach { f ->
                        FilterChip(
                            selected = source == f,
                            onClick = { sourceRaw = f.raw },
                            label = { Text(f.label) },
                        )
                    }
                    if (roles.isNotEmpty()) {
                        Box {
                            FilterChip(
                                selected = roleFilter.isNotEmpty(),
                                onClick = { roleMenuOpen = true },
                                label = { Text(roleFilter.ifEmpty { tr("角色", "Role") }) },
                            )
                            DropdownMenu(expanded = roleMenuOpen, onDismissRequest = { roleMenuOpen = false }) {
                                DropdownMenuItem(
                                    text = { Text(tr("全部角色", "All roles")) },
                                    onClick = { roleFilter = ""; roleMenuOpen = false },
                                )
                                roles.forEach { r ->
                                    DropdownMenuItem(
                                        text = { Text(r) },
                                        onClick = { roleFilter = r; roleMenuOpen = false },
                                    )
                                }
                            }
                        }
                    }
                    if (archivedCount > 0) {
                        FilterChip(
                            selected = false,
                            onClick = { showArchivedDialog = true },
                            label = { Text(tr("已归档 $archivedCount", "Archived $archivedCount")) },
                            leadingIcon = { Icon(Icons.Outlined.Archive, null, modifier = Modifier.size(15.dp)) },
                        )
                    }
                }
            }
            item { ErrorBanner(work.error) }
            workListItems(
                groups = groups,
                timezone = work.timezone,
                expandedSeen = expandedSeen,
                onToggleSeen = { k -> expandedSeen = if (k in expandedSeen) expandedSeen - k else expandedSeen + k },
                onOpen = { item ->
                    if (canAutoMarkSeen(item)) {
                        scope.launch { work.markSeen(listOf(item.id)) }
                    }
                    when (val t = workTarget(item)) {
                        is WorkTarget.Session -> open {
                            if (t.threadIndex != null) onOpenThread(t.sessionId, t.threadIndex) else onOpenTask(t.sessionId)
                        }
                        is WorkTarget.Url -> runCatching { uriHandler.openUri(t.url) }
                        WorkTarget.Assistant -> open { onOpenAssistant(askKeyOf(item.id)) }
                        WorkTarget.None -> askItem = item
                    }
                },
                onMarkSeen = { ids -> scope.launch { work.markSeen(ids) } },
                allItems = items,
                pendingSessionIds = pendingSessionIds,
                highlightId = highlightId?.takeIf { it.isNotEmpty() },
                searching = q.isNotEmpty(),
                expandedSubtasks = expandedSubtasks,
                onToggleSubtasks = { id, open -> expandedSubtasks = expandedSubtasks + (id to open) },
                expandedPinned = expandedPinned,
                onTogglePinnedExpand = { expandedPinned = true },
                onLongClickItem = { item, ownSig -> menuEntry = item to ownSig },
            )
            if (q.length >= 2 && (extraHits.isNotEmpty() || searchingArchive)) {
                item(key = "hdr-search-hits") {
                    SectionHeader(
                        if (searchingArchive) tr("正在检索已归档与全文…", "Searching archived & full text…")
                        else tr("归档与全文命中 ${extraHits.size}", "Archived & full-text matches ${extraHits.size}"),
                    )
                }
                items(extraHits.size, key = { i -> "sh-" + extraHits[i].taskId + "-" + extraHits[i].lastAt }) { i ->
                    val hit = extraHits[i]
                    val nowMs = System.currentTimeMillis()
                    Row(
                        Modifier
                            .fillMaxWidth()
                            .clickable {
                                open {
                                    if (hit.taskId.startsWith("as:")) onOpenAssistant(askKeyOf(hit.taskId))
                                    else onOpenTask(hit.taskId)
                                }
                            }
                            .padding(horizontal = 16.dp, vertical = 8.dp),
                        verticalAlignment = Alignment.Top,
                    ) {
                        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(3.dp)) {
                            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                                Text(
                                    hit.title.ifBlank { hit.taskId },
                                    style = MaterialTheme.typography.bodySmall,
                                    fontWeight = FontWeight.Medium,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                    modifier = Modifier.weight(1f, fill = false),
                                )
                                if (hit.archived) {
                                    Text(
                                        tr("已归档", "Archived"),
                                        style = MaterialTheme.typography.labelSmall,
                                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                                        modifier = Modifier.background(ownwardColors.Surface2, RoundedCornerShape(999.dp)).padding(horizontal = 6.dp, vertical = 1.dp),
                                    )
                                }
                                if (hit.lastAt > 0L) {
                                    Text(
                                        ageText(hit.lastAt, nowMs),
                                        style = MaterialTheme.typography.labelSmall,
                                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                                    )
                                }
                            }
                            if (!hit.snippet.isNullOrBlank()) {
                                Text(
                                    hit.snippet,
                                    style = MaterialTheme.typography.labelSmall,
                                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                                    maxLines = 2,
                                    overflow = TextOverflow.Ellipsis,
                                )
                            }
                        }
                        if (hit.archived) {
                            TextButton(
                                onClick = {
                                    scope.launch {
                                        if (work.restoreSession(hit.taskId)) {
                                            searchHits = searchHits.filterNot { it.taskId == hit.taskId }
                                            snackbar.showSnackbar(tr("已恢复到工作中", "Restored to active"))
                                        }
                                    }
                                },
                                contentPadding = PaddingValues(horizontal = 8.dp, vertical = 0.dp),
                            ) {
                                Text(tr("恢复", "Restore"), style = MaterialTheme.typography.labelSmall)
                            }
                        }
                    }
                    HorizontalDivider(Modifier.padding(start = 16.dp))
                }
            }
            if (work.payload != null && groups.isEmpty() && extraHits.isEmpty() && !searchingArchive && work.error == null) item {
                if (attentionFilter != WorkAttentionFilter.ALL) {
                    Column(Modifier.padding(32.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                        Text(
                            if (attentionFilter == WorkAttentionFilter.PENDING) tr("当前没有待处理事项", "No items waiting for you")
                            else tr("已全部已读", "All caught up"),
                            style = MaterialTheme.typography.bodyMedium,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                        TextButton(onClick = { attentionFilterRaw = WorkAttentionFilter.ALL.raw }) {
                            Text(tr("查看全部", "View all"))
                        }
                    }
                } else {
                    val emptyMsg = when {
                        q.isNotEmpty() -> tr("没有匹配「$q」的事项", "Nothing matches \"$q\"")
                        source == WorkSourceFilter.HAND -> tr("暂无手头事项，点右上角新建或在主对话交代", "No active handoff items. Tap + or tell Main chat.")
                        source == WorkSourceFilter.AUTO -> tr("最近没有自动运行的记录", "No automated runs recently")
                        else -> tr("还没有事项", "No items yet")
                    }
                    Text(
                        emptyMsg,
                        style = MaterialTheme.typography.bodyMedium,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                        modifier = Modifier.padding(32.dp),
                    )
                }
            }
        }
    }

    menuEntry?.let { (item, ownSig) ->
        val canPin = pinRefOfItem(item) != null
        val pinnedNow = isItemPinned(item, work.pinned)
        val allowMarkSeen = canQuickMarkSeen(item)
        val allowDismiss = !allowMarkSeen && canQuickDismiss(item)
        val allowMarkUnread = !allowMarkSeen && !allowDismiss && canMarkUnread(item, ownSig)
        val allowArchive = canArchiveMobileItem(item)
        AlertDialog(
            onDismissRequest = { menuEntry = null },
            title = { Text(workHeadline(item), maxLines = 2) },
            text = {
                Column {
                    if (canPin) {
                        TextButton(
                            onClick = {
                                menuEntry = null
                                scope.launch { work.togglePin(item) }
                            },
                            modifier = Modifier.fillMaxWidth(),
                        ) {
                            Text(if (pinnedNow) tr("取消置顶", "Unpin") else tr("置顶到顶部", "Pin to top"))
                        }
                    }
                    if (allowMarkSeen) {
                        TextButton(
                            onClick = {
                                menuEntry = null
                                scope.launch { work.markSeen(listOf(item.id)) }
                            },
                            modifier = Modifier.fillMaxWidth(),
                        ) {
                            Text(tr("标为已读", "Mark as read"))
                        }
                    } else if (allowDismiss) {
                        TextButton(
                            onClick = {
                                menuEntry = null
                                scope.launch { work.markSeen(listOf(item.id)) }
                            },
                            modifier = Modifier.fillMaxWidth(),
                        ) {
                            Text(if (item.kind == "pr") tr("不再提醒", "Dismiss PR") else tr("忽略失败", "Dismiss failure"))
                        }
                    } else if (allowMarkUnread) {
                        TextButton(
                            onClick = {
                                menuEntry = null
                                scope.launch {
                                    if (work.markUnread(listOf(item.id))) {
                                        snackbar.showSnackbar(tr("已标为未读", "Marked as unread"))
                                    }
                                }
                            },
                            modifier = Modifier.fillMaxWidth(),
                        ) {
                            Text(tr("标为未读", "Mark as unread"))
                        }
                    }
                    if (allowArchive) {
                        TextButton(
                            onClick = {
                                menuEntry = null
                                scope.launch {
                                    val targetId = work.archive(item) ?: return@launch
                                    val action = snackbar.showSnackbar(
                                        message = tr("已归档", "Archived"),
                                        actionLabel = tr("撤销", "Undo"),
                                        duration = SnackbarDuration.Short,
                                    )
                                    if (action == SnackbarResult.ActionPerformed) {
                                        work.restoreSession(targetId)
                                    }
                                }
                            },
                            modifier = Modifier.fillMaxWidth(),
                        ) {
                            Text(tr("归档", "Archive"))
                        }
                    }
                }
            },
            confirmButton = { TextButton(onClick = { menuEntry = null }) { Text(tr("取消", "Cancel")) } },
        )
    }

    if (showArchivedDialog) {
        ArchivedSessionsDialog(
            client = client,
            onDismiss = { showArchivedDialog = false },
            onOpenTask = { id -> showArchivedDialog = false; open { onOpenTask(id) } },
            onOpenAssistant = { key -> showArchivedDialog = false; open { onOpenAssistant(key) } },
            onRestored = { scope.launch { work.refresh() } },
        )
    }

    askItem?.let { a ->
        AlertDialog(
            onDismissRequest = { askItem = null },
            title = { Text(workHeadline(a), maxLines = 2) },
            text = { Text(a.conclusion.ifBlank { a.reason.ifBlank { tr("暂无答复", "No reply yet") } }) },
            confirmButton = { TextButton(onClick = { askItem = null }) { Text(tr("好", "OK")) } },
        )
    }
}

@Composable
private fun ArchivedSessionsDialog(
    client: OwnwardClient,
    onDismiss: () -> Unit,
    onOpenTask: (String) -> Unit,
    onOpenAssistant: (String) -> Unit,
    onRestored: () -> Unit,
) {
    var tasks by remember { mutableStateOf<List<RecentSession>>(emptyList()) }
    var assistantKeys by remember { mutableStateOf<List<Pair<String, String>>>(emptyList()) }
    var loading by remember { mutableStateOf(true) }
    var busyIds by remember { mutableStateOf(setOf<String>()) }
    var error by remember { mutableStateOf<String?>(null) }
    val scope = rememberCoroutineScope()

    suspend fun load() = coroutineScope {
        loading = true
        val recDef = async { runCatching { client.recentSessions(archived = true) }.getOrNull() }
        val idxDef = async { runCatching { client.archivedSessions() }.getOrNull() }
        recDef.await()?.let { list -> tasks = list.sortedByDescending { it.lastAt } }
        val idx = idxDef.await()
        if (idx?.ok == true) {
            assistantKeys = idx.assistantArchived.entries.map { it.key to it.value }.sortedByDescending { it.second }
            error = null
        } else if (tasks.isEmpty()) {
            error = tr("已归档列表加载失败", "Failed to load archived list")
        }
        loading = false
    }

    LaunchedEffect(Unit) { load() }

    fun restore(id: String) {
        if (id in busyIds) return
        busyIds = busyIds + id
        scope.launch {
            try {
                client.archiveSessions(listOf(id), restore = true)
                tasks = tasks.filterNot { it.id == id }
                if (id.startsWith("as:")) {
                    val k = id.removePrefix("as:")
                    assistantKeys = assistantKeys.filterNot { it.first == k }
                }
                onRestored()
            } catch (e: Exception) {
                if (e is CancellationException) throw e
                error = e.message ?: tr("恢复失败", "Restore failed")
            } finally {
                busyIds = busyIds - id
            }
        }
    }

    val nowMs = System.currentTimeMillis()
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text(tr("已归档", "Archived")) },
        text = {
            Column(
                Modifier
                    .fillMaxWidth()
                    .heightIn(max = 420.dp)
                    .verticalScroll(rememberScrollState()),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                error?.let { Text(it, style = MaterialTheme.typography.bodySmall, color = ownwardColors.Danger) }
                when {
                    loading -> Box(Modifier.fillMaxWidth().padding(16.dp), contentAlignment = Alignment.Center) { CircularProgressIndicator() }
                    tasks.isEmpty() && assistantKeys.isEmpty() -> Text(tr("暂无已归档会话", "No archived sessions"), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                    else -> {
                        if (tasks.isNotEmpty()) {
                            Text(tr("已归档会话 (${tasks.size})", "Archived sessions (${tasks.size})"), style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
                            tasks.forEach { s ->
                                Surface(shape = RoundedCornerShape(10.dp), color = ownwardColors.Surface1, modifier = Modifier.fillMaxWidth()) {
                                    Row(Modifier.padding(horizontal = 10.dp, vertical = 8.dp), verticalAlignment = Alignment.CenterVertically) {
                                        Column(Modifier.weight(1f).clickable { onOpenTask(s.id) }) {
                                            Text(s.title.ifBlank { s.id }, style = MaterialTheme.typography.bodySmall, fontWeight = FontWeight.Medium, maxLines = 2, overflow = TextOverflow.Ellipsis)
                                            val meta = listOfNotNull(s.roleName?.takeIf { it.isNotBlank() }, s.project.takeIf { it.isNotBlank() }, if (s.lastAt > 0L) ageText(s.lastAt, nowMs) else null).joinToString(" · ")
                                            if (meta.isNotEmpty()) Text(meta, style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 1, overflow = TextOverflow.Ellipsis)
                                        }
                                        TextButton(enabled = s.id !in busyIds, onClick = { restore(s.id) }) {
                                            Text(tr("恢复", "Restore"), style = MaterialTheme.typography.labelSmall)
                                        }
                                    }
                                }
                            }
                        }
                        if (assistantKeys.isNotEmpty()) {
                            Text(tr("已归档主对话事卡 (${assistantKeys.size})", "Archived main chat cards (${assistantKeys.size})"), style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
                            assistantKeys.forEach { (k, at) ->
                                Surface(shape = RoundedCornerShape(10.dp), color = ownwardColors.Surface1, modifier = Modifier.fillMaxWidth()) {
                                    Row(Modifier.padding(horizontal = 10.dp, vertical = 8.dp), verticalAlignment = Alignment.CenterVertically) {
                                        Column(Modifier.weight(1f).clickable { onOpenAssistant(k) }) {
                                            Text(tr("主对话事卡 · ${k.take(12)}", "Main chat card · ${k.take(12)}"), style = MaterialTheme.typography.bodySmall, fontWeight = FontWeight.Medium)
                                            if (at.isNotEmpty()) Text(timeAgoIso(at), style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                                        }
                                        TextButton(enabled = "as:$k" !in busyIds, onClick = { restore("as:$k") }) {
                                            Text(tr("恢复", "Restore"), style = MaterialTheme.typography.labelSmall)
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
        },
        confirmButton = { TextButton(onClick = onDismiss) { Text(tr("关闭", "Close")) } },
    )
}
