package ai.ownward.app.ui

import ai.ownward.app.data.OwnwardClient
import ai.ownward.app.data.RecentSession
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.statusBars
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Add
import androidx.compose.material.icons.filled.Search
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.FilterChip
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Scaffold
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
import androidx.compose.ui.unit.dp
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
    highlightId: String? = null,
    onHighlightShown: () -> Unit = {},
) {
    val work = remember(client) { WorkListState(client) }
    var sourceRaw by rememberSaveable { mutableStateOf(WorkSourceFilter.HAND.raw) }
    val source = WorkSourceFilter.from(sourceRaw)
    var roleFilter by rememberSaveable { mutableStateOf("") }
    var roleMenuOpen by remember { mutableStateOf(false) }
    var expandedSeen by remember { mutableStateOf(setOf<String>()) }
    var expandedSubtasks by remember { mutableStateOf(mapOf<String, Boolean>()) }
    var askItem by remember { mutableStateOf<ai.ownward.app.data.WorkItem?>(null) }
    var recent by remember { mutableStateOf<List<RecentSession>>(emptyList()) }
    var searching by remember { mutableStateOf(false) }
    var query by rememberSaveable { mutableStateOf("") }
    val scope = rememberCoroutineScope()
    val uriHandler = LocalUriHandler.current
    val keyboard = LocalSoftwareKeyboardController.current

    WorkListEffects(work)

    val highlightVisible = highlightId?.isNotEmpty() == true && work.payload?.items?.any { it.id == highlightId } == true
    LaunchedEffect(highlightVisible, highlightId) {
        if (highlightId == null) return@LaunchedEffect
        if (highlightVisible || highlightId.isEmpty()) {
            kotlinx.coroutines.delay(if (highlightVisible) 6000 else 0)
            onHighlightShown()
        }
    }

    val q = query.trim()
    LaunchedEffect(q.isNotEmpty()) {
        if (q.isNotEmpty() && recent.isEmpty()) {
            runCatching { client.recentSessions() }.onSuccess { recent = it }
        }
    }

    val items = work.payload?.items.orEmpty()
    val roles = remember(items) { items.map(::whoName).filter { it.isNotEmpty() }.distinct().sorted() }
    val groups = remember(items, recent, pendingSessionIds, source, q, roleFilter) {
        v4WorkSections(items, recent, pendingSessionIds, source, q, roleFilter)
    }

    fun open(go: () -> Unit) {
        keyboard?.hide()
        go()
    }

    Scaffold(
        containerColor = MaterialTheme.colorScheme.background,
        contentWindowInsets = WindowInsets.statusBars,
        topBar = {
            TopAppBar(
                title = {
                    if (searching) SearchField(
                        value = query,
                        onValueChange = { query = it },
                        onClose = { searching = false; query = "" },
                        placeholder = tr("搜索标题、角色、项目", "Search titles, roles, projects"),
                        modifier = Modifier.fillMaxWidth(),
                    ) else Text(tr("事项", "Work"), fontWeight = FontWeight.Bold)
                },
                actions = {
                    if (!searching) {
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
                    if (q.isNotEmpty()) {
                        Text(
                            tr("含更早会话", "Includes older sessions"),
                            style = MaterialTheme.typography.labelSmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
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
                highlightId = highlightId?.takeIf { it.isNotEmpty() },
                searching = q.isNotEmpty(),
                expandedSubtasks = expandedSubtasks,
                onToggleSubtasks = { id, open -> expandedSubtasks = expandedSubtasks + (id to open) },
            )
            if (work.payload != null && groups.isEmpty() && work.error == null) item {
                val emptyMsg = when {
                    q.isNotEmpty() -> tr("没有匹配「$q」的事项", "Nothing matches \"$q\"")
                    source == WorkSourceFilter.HAND -> tr("暂无手头事项，点右上角新建或在主对话交代", "No active handoff items. Tap + or tell Assistant.")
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

    askItem?.let { a ->
        AlertDialog(
            onDismissRequest = { askItem = null },
            title = { Text(a.title.ifBlank { tr("主助手", "Assistant") }, maxLines = 2) },
            text = { Text(a.conclusion.ifBlank { a.reason.ifBlank { tr("暂无答复", "No reply yet") } }) },
            confirmButton = { TextButton(onClick = { askItem = null }) { Text(tr("好", "OK")) } },
        )
    }
}
