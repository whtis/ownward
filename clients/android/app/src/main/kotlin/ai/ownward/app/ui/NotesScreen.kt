package ai.ownward.app.ui

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.selection.toggleable
import androidx.compose.ui.semantics.Role
import androidx.compose.material3.Checkbox
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.filled.Clear
import androidx.compose.material.icons.filled.KeyboardArrowDown
import androidx.compose.material.icons.filled.KeyboardArrowUp
import androidx.compose.material.icons.filled.MoreVert
import androidx.compose.material.icons.filled.PushPin
import androidx.compose.material.icons.filled.Search
import androidx.compose.material.icons.outlined.PushPin
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.FilterChip
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Scaffold
import androidx.compose.material3.SegmentedButton
import androidx.compose.material3.SegmentedButtonDefaults
import androidx.compose.material3.SingleChoiceSegmentedButtonRow
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBar
import androidx.compose.material3.TopAppBarDefaults
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import ai.ownward.app.AppRoute
import ai.ownward.app.data.OwnwardClient
import ai.ownward.app.data.ShareAdminItem
import ai.ownward.app.data.ShareRevisionItem
import ai.ownward.app.data.VaultNoteFile
import ai.ownward.app.data.VaultSearchHit
import ai.ownward.app.ui.theme.ownwardColors
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

val DEFAULT_LIBRARY_TABS = listOf("notes", "shares", "files")
private const val LIBRARY_TABS_PREF_KEY = "library_tabs_v1"

fun normalizeLibraryTabOrder(raw: List<String>): List<String> {
    val out = mutableListOf<String>()
    for (item in raw) {
        if (item in DEFAULT_LIBRARY_TABS && item !in out) out += item
    }
    for (key in DEFAULT_LIBRARY_TABS) {
        if (key !in out) out += key
    }
    return out
}

fun moveLibraryTabOrder(order: List<String>, tab: String, delta: Int): List<String> {
    val cur = normalizeLibraryTabOrder(order).toMutableList()
    val from = cur.indexOf(tab)
    if (from < 0) return cur
    val target = (from + delta).coerceIn(0, cur.lastIndex)
    if (from == target) return cur
    cur.removeAt(from)
    cur.add(target, tab)
    return cur
}

private fun loadCachedLibraryTabs(context: android.content.Context): List<String> {
    val raw = context.getSharedPreferences("ownward_prefs", android.content.Context.MODE_PRIVATE)
        .getString(LIBRARY_TABS_PREF_KEY, null)
        ?.split(",")
        .orEmpty()
    return normalizeLibraryTabOrder(raw)
}

private fun saveCachedLibraryTabs(context: android.content.Context, tabs: List<String>) {
    context.getSharedPreferences("ownward_prefs", android.content.Context.MODE_PRIVATE)
        .edit()
        .putString(LIBRARY_TABS_PREF_KEY, normalizeLibraryTabOrder(tabs).joinToString(","))
        .apply()
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun NotesScreen(
    client: OwnwardClient,
    onBack: () -> Unit,
    onOpenNote: (String) -> Unit,
    onOpenRoute: (AppRoute) -> Unit = {},
) {
    val context = LocalContext.current
    var tabOrder by remember { mutableStateOf(loadCachedLibraryTabs(context)) }
    var activeTab by rememberSaveable { mutableStateOf(tabOrder.first()) } // notes | shares | files
    var userPickedTab by rememberSaveable { mutableStateOf(false) }
    var showOrderDialog by remember { mutableStateOf(false) }
    var files by remember { mutableStateOf<List<VaultNoteFile>>(emptyList()) }
    var pinned by remember { mutableStateOf<List<String>>(emptyList()) }
    var recentPaths by remember { mutableStateOf<List<String>>(emptyList()) }
    var query by rememberSaveable { mutableStateOf("") }
    var fileQuery by rememberSaveable { mutableStateOf("") }
    val currentQuery = if (activeTab == "files") fileQuery else query
    fun changeQuery(value: String) {
        if (activeTab == "files") fileQuery = value else query = value
    }
    var searchHits by remember { mutableStateOf<List<VaultSearchHit>>(emptyList()) }
    var searchingFullText by remember { mutableStateOf(false) }
    var loading by remember { mutableStateOf(true) }
    var error by remember { mutableStateOf<String?>(null) }

    var shares by remember { mutableStateOf<List<ShareAdminItem>>(emptyList()) }
    var shareVisRaw by rememberSaveable { mutableStateOf(ShareVisibilityFilter.ALL.raw) }
    val shareVis = ShareVisibilityFilter.entries.firstOrNull { it.raw == shareVisRaw } ?: ShareVisibilityFilter.ALL
    var hideExpired by rememberSaveable { mutableStateOf(false) }
    var sharesLoaded by remember { mutableStateOf(false) }
    var sharesError by remember { mutableStateOf<String?>(null) }
    var selectedShare by remember { mutableStateOf<ShareAdminItem?>(null) }
    var pendingCleanGroup by remember { mutableStateOf<ShareDuplicateGroup?>(null) }
    var archived by rememberSaveable { mutableStateOf(false) }
    var organizing by remember { mutableStateOf(false) }
    var confirmRows by remember { mutableStateOf<List<ShareAdminItem>?>(null) }
    var picked by remember(client, query, activeTab, shareVis, hideExpired, archived) {
        mutableStateOf<List<ShareAdminItem>?>(null)
    }
    val selecting = picked != null
    BackHandler(enabled = selecting) { if (!organizing) picked = null }

    val snackbar = remember { SnackbarHostState() }
    val scope = rememberCoroutineScope()

    suspend fun loadVault() = coroutineScope {
        loading = true
        val pDef = async { runCatching { client.vaultPrefs() }.getOrNull() }
        try {
            files = client.vaultList()
            error = null
        } catch (e: Exception) {
            if (e is CancellationException) throw e
            error = e.message
        }
        pDef.await()?.takeIf { it.ok }?.let { prefs ->
            pinned = prefs.pinned
            recentPaths = prefs.recent.map { it.path }
            if (prefs.tabs.isNotEmpty()) {
                val synced = normalizeLibraryTabOrder(prefs.tabs)
                tabOrder = synced
                saveCachedLibraryTabs(context, synced)
                if (!userPickedTab) activeTab = synced.first()
            }
        }
        loading = false
    }

    fun applyTabOrder(next: List<String>) {
        val normalized = normalizeLibraryTabOrder(next)
        if (normalized == tabOrder) return
        tabOrder = normalized
        saveCachedLibraryTabs(context, normalized)
        scope.launch {
            val saved = runCatching { client.vaultSaveTabs(normalized) }.getOrNull()
            if (saved != null && saved.ok && saved.tabs.isNotEmpty()) {
                val synced = normalizeLibraryTabOrder(saved.tabs)
                tabOrder = synced
                saveCachedLibraryTabs(context, synced)
            } else {
                snackbar.showSnackbar(tr("页签顺序保存失败", "Failed to save tab order"))
            }
        }
    }

    suspend fun loadShares() {
        try {
            val res = client.shares(includeExpired = true)
            if (res.ok) {
                shares = res.shares
                sharesError = null
            } else {
                sharesError = tr("分享列表加载失败", "Failed to load shares")
            }
        } catch (e: Exception) {
            if (e is CancellationException) throw e
            sharesError = e.message
        }
        sharesLoaded = true
    }

    LaunchedEffect(Unit) {
        coroutineScope {
            val v = async { loadVault() }
            val s = async { loadShares() }
            v.await(); s.await()
        }
    }

    val q = query.trim()
    LaunchedEffect(q) {
        if (q.length < 2) {
            searchHits = emptyList()
            searchingFullText = false
            return@LaunchedEffect
        }
        searchingFullText = true
        delay(300)
        try {
            val r = client.vaultSearch(q)
            searchHits = if (r.ok) r.hits else emptyList()
        } catch (e: Exception) {
            if (e is CancellationException) throw e
            searchHits = emptyList()
        } finally {
            searchingFullText = false
        }
    }

    val byPath = remember(files) { files.associateBy { it.path } }
    val pinnedFiles = remember(pinned, byPath) { pinned.mapNotNull { byPath[it] } }
    val recentFiles = remember(recentPaths, pinned, byPath) {
        val pinSet = pinned.toSet()
        recentPaths.filter { it !in pinSet }.mapNotNull { byPath[it] }.take(8)
    }
    val nameFiltered = remember(files, q) { noteNameMatches(files, q) }
    val filteredShares = remember(shares, q, shareVis, hideExpired, archived) {
        filterShares(shares, q, shareVis, hideExpired, archived)
    }
    val shareQueryHits = remember(shares, q) {
        if (q.isEmpty()) 0 else filterShares(shares, q, ShareVisibilityFilter.ALL, false).size
    }
    val noteQueryHits = remember(q, nameFiltered, searchHits) {
        if (q.isEmpty()) 0 else maxOf(nameFiltered.size, searchHits.size)
    }
    val dupGroups = remember(filteredShares) { findDuplicateShareGroups(filteredShares) }
    val archiveLabel = if (archived) tr("恢复", "Restore") else tr("归档", "Archive")
    val archiveAction = if (archived) "restore" else "archive"
    val chosen = picked.orEmpty()
    val selectedIds = chosen.mapTo(hashSetOf()) { it.token }

    fun organize(action: String, targets: List<ShareAdminItem>) {
        if (organizing) return
        pendingCleanGroup = null
        confirmRows = null
        if (!shareSelectionCurrent(filteredShares, targets)) {
            picked = null
            scope.launch {
                snackbar.showSnackbar(tr("请刷新后重新选择 1–200 份分享，旧版服务需先升级", "Refresh and choose 1–200 shares. Older servers may need updating."))
            }
            return
        }
        organizing = true
        scope.launch {
            val message = try {
                val result = client.organizeShares(action, targets)
                if (!result.ok || result.count != targets.size) error(result.msg)
                picked = null
                val tokens = targets.mapTo(hashSetOf()) { it.token }
                shares = if (action == "delete") shares.filterNot { it.token in tokens }
                    else shares.map { row ->
                        if (row.token !in tokens) row else row.copy(archived = action == "archive", stateTag = result.tags.getValue(row.token))
                    }
                when {
                    result.cleanupFailedCount > 0 -> tr("链接已失效，${result.cleanupFailedCount} 份文件未完全清理", "Links removed. ${result.cleanupFailedCount} files need cleanup.")
                    action == "delete" -> tr("已删除 ${result.count} 份分享", "Deleted ${result.count} shares")
                    action == "restore" -> tr("已恢复 ${result.count} 份分享", "Restored ${result.count} shares")
                    else -> tr("已归档 ${result.count} 份，访问权限不变", "Archived ${result.count} shares. Access is unchanged.")
                }
            } catch (e: Exception) {
                if (e is CancellationException) throw e
                picked = null
                loadShares()
                e.message?.takeIf { it.isNotBlank() } ?: tr("操作失败，请重试", "Action failed. Try again.")
            } finally { organizing = false }
            snackbar.showSnackbar(message)
        }
    }

    Scaffold(
        containerColor = MaterialTheme.colorScheme.background,
        snackbarHost = { SnackbarHost(snackbar) },
        topBar = {
            Column(Modifier.glassBar()) {
                TopAppBar(
                    title = { Text(tr("资料库", "Library"), fontWeight = FontWeight.Bold) },
                    navigationIcon = {
                        IconButton(onClick = { if (selecting) picked = null else onBack() }) { Icon(Icons.AutoMirrored.Filled.ArrowBack, tr("返回", "Back")) }
                    },
                    actions = {
                        IconButton(onClick = { showOrderDialog = true }) {
                            Icon(Icons.Filled.MoreVert, tr("自定义页签顺序", "Customize tab order"))
                        }
                    },
                    colors = TopAppBarDefaults.topAppBarColors(containerColor = Color.Transparent),
                )
                SingleChoiceSegmentedButtonRow(
                    modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 2.dp),
                ) {
                    tabOrder.forEachIndexed { idx, key ->
                        SegmentedButton(
                            selected = activeTab == key,
                            onClick = {
                                userPickedTab = true
                                activeTab = key
                            },
                            shape = SegmentedButtonDefaults.itemShape(index = idx, count = tabOrder.size),
                            icon = {},
                        ) {
                            val label = when (key) {
                                "notes" -> tr("笔记 (${files.size})", "Notes (${files.size})")
                                "shares" -> tr("分享 (${shares.size})", "Shares (${shares.size})")
                                else -> tr("文件", "Files")
                            }
                            Text(label, maxLines = 1, overflow = TextOverflow.Ellipsis)
                        }
                    }
                }
                if (selecting) {
                    Row(Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()).padding(horizontal = 10.dp), verticalAlignment = Alignment.CenterVertically) {
                        val all = chosen.size == filteredShares.size && chosen.isNotEmpty()
                        TextButton(enabled = !organizing && filteredShares.size in 1..200,
                            onClick = { picked = if (all) emptyList() else filteredShares }) {
                            Text(if (all) tr("全不选", "None") else tr("全选", "All"))
                        }
                        Text("${chosen.size} / ${minOf(filteredShares.size, 200)}", style = MaterialTheme.typography.labelMedium)
                        Spacer(Modifier.width(6.dp))
                        TextButton(enabled = !organizing && chosen.isNotEmpty(), onClick = { organize(archiveAction, chosen) }) { Text(archiveLabel) }
                        TextButton(enabled = !organizing && chosen.isNotEmpty(), onClick = { confirmRows = chosen }) { Text(tr("删除", "Delete")) }
                        TextButton(enabled = !organizing, onClick = { picked = null }) { Text(tr("取消", "Cancel")) }
                    }
                    if (filteredShares.size > 200) Text(tr("每次最多选择 200 份", "Choose up to 200 at a time"), Modifier.padding(horizontal = 16.dp))
                } else OutlinedTextField(
                    value = currentQuery,
                    onValueChange = ::changeQuery,
                    singleLine = true,
                    placeholder = {
                        Text(
                            if (activeTab == "files") tr("搜索文件名…", "Search filenames…")
                            else if (activeTab == "notes") tr("搜索笔记标题、正文或分享…", "Search notes or shares…")
                            else tr("搜索分享标题、来源或笔记…", "Search shares, source or notes…"),
                        )
                    },
                    leadingIcon = { Icon(Icons.Filled.Search, null) },
                    trailingIcon = {
                        if (currentQuery.isNotEmpty()) {
                            IconButton(onClick = { changeQuery("") }) { Icon(Icons.Filled.Clear, tr("清空", "Clear")) }
                        }
                    },
                    shape = RoundedCornerShape(12.dp),
                    modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 6.dp),
                )
                if (activeTab != "files") ErrorBanner(if (activeTab == "notes") error else sharesError)
            }
        },
    ) { padding ->
        if (showOrderDialog) {
            AlertDialog(
                onDismissRequest = { showOrderDialog = false },
                title = { Text(tr("页签顺序", "Tab order")) },
                text = {
                    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                        Text(
                            tr("排在首位的页签作为默认打开页，顺序在电脑与手机间同步。", "The first tab opens by default and syncs across desktop and mobile."),
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                        tabOrder.forEachIndexed { idx, key ->
                            val shortTitle = when (key) {
                                "notes" -> tr("笔记", "Notes")
                                "shares" -> tr("分享", "Shares")
                                else -> tr("文件", "Files")
                            }
                            Surface(
                                shape = RoundedCornerShape(10.dp),
                                color = ownwardColors.Surface1,
                                modifier = Modifier.fillMaxWidth(),
                            ) {
                                Row(
                                    modifier = Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 4.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                ) {
                                    Text("${idx + 1}", style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.width(20.dp))
                                    Text(shortTitle, style = MaterialTheme.typography.bodyMedium, fontWeight = FontWeight.Medium, modifier = Modifier.weight(1f))
                                    if (idx == 0) {
                                        Text(
                                            tr("默认", "Default"),
                                            style = MaterialTheme.typography.labelSmall,
                                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                                            modifier = Modifier.padding(end = 6.dp),
                                        )
                                    }
                                    IconButton(
                                        onClick = { applyTabOrder(moveLibraryTabOrder(tabOrder, key, -1)) },
                                        enabled = idx > 0,
                                        modifier = Modifier.size(36.dp),
                                    ) {
                                        Icon(Icons.Filled.KeyboardArrowUp, tr("前移", "Move earlier"))
                                    }
                                    IconButton(
                                        onClick = { applyTabOrder(moveLibraryTabOrder(tabOrder, key, 1)) },
                                        enabled = idx < tabOrder.lastIndex,
                                        modifier = Modifier.size(36.dp),
                                    ) {
                                        Icon(Icons.Filled.KeyboardArrowDown, tr("后移", "Move later"))
                                    }
                                }
                            }
                        }
                    }
                },
                dismissButton = {
                    if (tabOrder != DEFAULT_LIBRARY_TABS) {
                        TextButton(onClick = { applyTabOrder(DEFAULT_LIBRARY_TABS) }) {
                            Text(tr("恢复默认", "Reset"))
                        }
                    }
                },
                confirmButton = {
                    TextButton(onClick = { showOrderDialog = false }) {
                        Text(tr("完成", "Done"))
                    }
                },
            )
        }
        // 切换页签时保留当前传输，切换连接时清空文件列表与临时副本。
        androidx.compose.runtime.key(client) {
            LibraryFilesTab(client, activeTab == "files", fileQuery.trim(), Modifier.fillMaxSize().padding(padding))
        }
        if (activeTab == "files") return@Scaffold
        if (activeTab == "notes" && loading && files.isEmpty()) {
            Box(Modifier.fillMaxSize().padding(padding), contentAlignment = Alignment.Center) {
                CircularProgressIndicator()
            }
            return@Scaffold
        }
        LazyColumn(
            Modifier.fillMaxSize().hazeContent(),
            contentPadding = PaddingValues(top = padding.calculateTopPadding() + 4.dp, bottom = padding.calculateBottomPadding() + 24.dp),
        ) {
            if (!selecting && q.isNotEmpty()) {
                if (activeTab == "notes" && shareQueryHits > 0) {
                    item(key = "cross-shares") {
                        TextButton(
                            onClick = { userPickedTab = true; archived = false; shareVisRaw = ShareVisibilityFilter.ALL.raw; hideExpired = false; activeTab = "shares" },
                            modifier = Modifier.padding(horizontal = 12.dp),
                        ) { Text(tr("分享命中 $shareQueryHits 项 →", "$shareQueryHits share matches →")) }
                    }
                } else if (activeTab == "shares" && noteQueryHits > 0) {
                    item(key = "cross-notes") {
                        TextButton(
                            onClick = { userPickedTab = true; activeTab = "notes" },
                            modifier = Modifier.padding(horizontal = 12.dp),
                        ) { Text(tr("笔记命中 $noteQueryHits 项 →", "$noteQueryHits note matches →")) }
                    }
                }
            }

            if (activeTab == "notes") {
                if (q.isEmpty()) {
                    if (pinnedFiles.isNotEmpty()) {
                        item(key = "hdr-pin") { SectionHeader(tr("已收藏", "Pinned")) }
                        items(pinnedFiles, key = { "pin-" + it.path }) { f ->
                            NoteFileRow(f, isPinned = true) { onOpenNote(f.path) }
                        }
                    }
                    if (recentFiles.isNotEmpty()) {
                        item(key = "hdr-rec") { SectionHeader(tr("最近打开", "Recent")) }
                        items(recentFiles, key = { "rec-" + it.path }) { f ->
                            NoteFileRow(f, isPinned = false) { onOpenNote(f.path) }
                        }
                    }
                    item(key = "hdr-all") { SectionHeader(tr("全部笔记 (${files.size})", "All notes (${files.size})")) }
                    items(files.take(120), key = { "all-" + it.path }) { f ->
                        NoteFileRow(f, isPinned = f.path in pinned) { onOpenNote(f.path) }
                    }
                } else {
                    if (nameFiltered.isNotEmpty()) {
                        item(key = "hdr-name") { SectionHeader(tr("文件名匹配 (${nameFiltered.size})", "Title matches (${nameFiltered.size})")) }
                        items(nameFiltered.take(40), key = { "nm-" + it.path }) { f ->
                            NoteFileRow(f, isPinned = f.path in pinned) { onOpenNote(f.path) }
                        }
                    }
                    if (q.length >= 2) {
                        item(key = "hdr-ft") {
                            SectionHeader(
                                if (searchingFullText) tr("正在全文搜索…", "Searching full text…")
                                else tr("正文命中 (${searchHits.size})", "Content matches (${searchHits.size})"),
                            )
                        }
                        items(searchHits, key = { "ft-" + it.path }) { hit ->
                            Surface(
                                shape = RoundedCornerShape(12.dp),
                                color = ownwardColors.Surface1,
                                modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 3.dp).clickable { onOpenNote(hit.path) },
                            ) {
                                Column(Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                                    Row(verticalAlignment = Alignment.CenterVertically) {
                                        Text(hit.name, style = MaterialTheme.typography.bodyMedium, fontWeight = FontWeight.Medium, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f))
                                        if (hit.dir.isNotEmpty()) {
                                            Text(hit.dir, style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 1)
                                        }
                                    }
                                    hit.matches.take(2).forEach { m ->
                                        Text("L${m.line}: ${m.text}", style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 1, overflow = TextOverflow.Ellipsis)
                                    }
                                }
                            }
                        }
                    }
                    if (nameFiltered.isEmpty() && !searchingFullText && searchHits.isEmpty()) {
                        item(key = "empty-q") {
                            Text(
                                tr("没有找到匹配「$q」的笔记", "No notes match \"$q\""),
                                style = MaterialTheme.typography.bodyMedium,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                                modifier = Modifier.padding(24.dp),
                            )
                        }
                    }
                }
            } else {
                if (!selecting) item(key = "shares-filters") {
                    Row(Modifier.fillMaxWidth().padding(horizontal = 16.dp), verticalAlignment = Alignment.CenterVertically) {
                        FilterChip(selected = archived, enabled = !organizing, onClick = { archived = !archived },
                            label = { Text(if (archived) tr("返回当前分享", "Back to current") else tr("已归档", "Archived")) })
                        Spacer(Modifier.weight(1f))
                        TextButton(enabled = !organizing && filteredShares.isNotEmpty(), onClick = { picked = emptyList() }) {
                            Text(tr("多选", "Select"))
                        }
                    }
                    Row(
                        Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()).padding(horizontal = 16.dp, vertical = 4.dp),
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        ShareVisibilityFilter.entries.forEach { f ->
                            FilterChip(
                                selected = shareVis == f,
                                onClick = { shareVisRaw = f.raw },
                                label = { Text(f.label) },
                            )
                        }
                        FilterChip(
                            selected = hideExpired,
                            onClick = { hideExpired = !hideExpired },
                            label = { Text(tr("隐藏过期", "Hide expired")) },
                        )
                    }
                }
                if (!selecting && dupGroups.isNotEmpty()) {
                    item(key = "hdr-dups") {
                        SectionHeader(tr("同源重复分享 (${dupGroups.size} 组)", "Duplicate source groups (${dupGroups.size})"))
                    }
                    items(dupGroups, key = { "dup-" + it.key }) { g ->
                        Surface(
                            shape = RoundedCornerShape(12.dp),
                            color = ownwardColors.Surface1,
                            modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 3.dp),
                        ) {
                            Row(Modifier.padding(horizontal = 12.dp, vertical = 10.dp), verticalAlignment = Alignment.CenterVertically) {
                                Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                                    Text(g.label, style = MaterialTheme.typography.bodySmall, fontWeight = FontWeight.Medium, maxLines = 1, overflow = TextOverflow.Ellipsis)
                                    Text(
                                        tr("共 ${g.items.size} 条 · 可清理 ${g.older.size} 条 (${formatShareBytes(g.olderBytes)})", "${g.items.size} total · ${g.older.size} older (${formatShareBytes(g.olderBytes)})"),
                                        style = MaterialTheme.typography.labelSmall,
                                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                                    )
                                }
                                TextButton(enabled = !organizing && g.older.size <= 200, onClick = { pendingCleanGroup = g }) {
                                    Text(tr("清理旧版", "Clean"), color = ownwardColors.Warn)
                                }
                            }
                        }
                    }
                }
                if (filteredShares.isEmpty()) {
                    if (sharesLoaded && sharesError == null) {
                        item(key = "shares-empty") {
                            Text(
                                if (q.isEmpty()) tr("没有符合条件的分享", "No matching shares")
                                else tr("没有找到匹配「$q」的分享", "No shares match \"$q\""),
                                style = MaterialTheme.typography.bodyMedium,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                                modifier = Modifier.padding(24.dp),
                            )
                        }
                    }
                } else {
                    item(key = "hdr-shares") {
                        SectionHeader(tr("分享列表 (${filteredShares.size})", "Shares (${filteredShares.size})"))
                    }
                    items(filteredShares, key = { "sh-" + it.id }) { item ->
                        val checked = item.token in selectedIds
                        ShareItemRow(item, if (selecting) checked else null, !organizing && (checked || chosen.size < 200),
                            archiveLabel, onArchive = { organize(archiveAction, listOf(item)) },
                            onDelete = { confirmRows = listOf(item) }) {
                            if (!selecting) selectedShare = item
                            else picked = if (checked) chosen.filterNot { it.token == item.token } else chosen + item
                        }
                    }
                }
            }
        }
    }

    selectedShare?.let { share ->
        ShareDetailDialog(
            client = client,
            share = share,
            onDismiss = { selectedShare = null },
            onOpenRoute = { route ->
                selectedShare = null
                onOpenRoute(route)
            },
            onUpdated = { updated ->
                shares = shares.map { if (it.id == updated.id) updated else it }
                selectedShare = updated
            },
            onDeleteTagged = { target ->
                selectedShare = null
                organize("delete", listOf(target))
            },
            onDeleted = { deletedId ->
                shares = shares.filterNot { it.id == deletedId }
                selectedShare = null
                scope.launch { snackbar.showSnackbar(tr("已删除分享", "Share deleted")) }
            },
        )
    }

    val group = pendingCleanGroup
    (confirmRows ?: group?.older)?.let { targets ->
        fun dismiss() { pendingCleanGroup = null; confirmRows = null }
        AlertDialog(
            onDismissRequest = ::dismiss,
            title = { Text(tr("删除 ${targets.size} 份分享？", "Delete ${targets.size} shares?")) },
            text = {
                Column {
                    if (group != null) Text(tr("保留最新的「${group.latest.title}」", "Keep the newest: ${group.latest.title}"))
                    Text(targets.take(3).joinToString("\n") { it.title.ifBlank { it.slug } }, maxLines = 4, overflow = TextOverflow.Ellipsis)
                    Text(tr("删除后原链接与历史快照都会失效，无法恢复。", "Links and snapshots will be permanently removed."))
                }
            },
            confirmButton = {
                Button(colors = ButtonDefaults.buttonColors(containerColor = ownwardColors.Danger),
                    onClick = { organize("delete", targets) }) { Text(tr("删除", "Delete")) }
            },
            dismissButton = { TextButton(onClick = ::dismiss) { Text(tr("取消", "Cancel")) } },
        )
    }
}

@Composable
private fun ShareItemRow(
    item: ShareAdminItem, checked: Boolean?, enabled: Boolean, archiveLabel: String,
    onArchive: () -> Unit, onDelete: () -> Unit, onClick: () -> Unit,
) {
    var menu by remember(item) { mutableStateOf(false) }
    val action = if (checked == null) Modifier.clickable(enabled = enabled, onClick = onClick)
        else Modifier.toggleable(checked, enabled, Role.Checkbox) { onClick() }
    val valInfo = shareValidityInfo(item)
    val rev = shareRevisionOf(item)
    val src = shareSourceLabel(item.source)
    val valColor = when (valInfo.tone) {
        "expired" -> ownwardColors.Danger
        "soon" -> ownwardColors.Warn
        else -> MaterialTheme.colorScheme.onSurfaceVariant
    }
    Surface(
        shape = RoundedCornerShape(12.dp),
        color = ownwardColors.Surface1,
        modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 3.dp).then(action),
    ) {
        Column(Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                if (checked != null) Checkbox(checked, onCheckedChange = null, enabled = enabled)
                Text(
                    item.title.ifBlank { item.slug },
                    style = MaterialTheme.typography.bodyMedium,
                    fontWeight = FontWeight.Medium,
                    color = if (item.expired) MaterialTheme.colorScheme.onSurfaceVariant else MaterialTheme.colorScheme.onSurface,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f),
                )
                Surface(shape = RoundedCornerShape(999.dp), color = ownwardColors.Surface2) {
                    Text(
                        shareVisibilityShortLabel(item.visibility),
                        style = MaterialTheme.typography.labelSmall,
                        fontWeight = FontWeight.SemiBold,
                        color = when (item.visibility) {
                            "link" -> ownwardColors.Warn
                            "passcode" -> MaterialTheme.colorScheme.primary
                            else -> MaterialTheme.colorScheme.onSurfaceVariant
                        },
                        modifier = Modifier.padding(horizontal = 7.dp, vertical = 2.dp),
                    )
                }
                if (checked == null) Box {
                    IconButton(enabled = enabled, onClick = { menu = true }) { Icon(Icons.Filled.MoreVert, tr("分享操作", "Share options")) }
                    DropdownMenu(expanded = menu, onDismissRequest = { menu = false }) {
                        DropdownMenuItem(text = { Text(archiveLabel) }, onClick = { menu = false; onArchive() })
                        DropdownMenuItem(text = { Text(tr("删除", "Delete"), color = ownwardColors.Danger) },
                            onClick = { menu = false; onDelete() })
                    }
                }
            }
            if (item.summary.isNotBlank()) {
                Text(item.summary, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 2, overflow = TextOverflow.Ellipsis)
            }
            Row(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.CenterVertically) {
                Text("v$rev", style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                Text("·", style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                Text(valInfo.text, style = MaterialTheme.typography.labelSmall, color = valColor)
                if (src.isNotEmpty()) {
                    Text("·", style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                    Text(src, style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f, fill = false))
                }
                Spacer(Modifier.weight(1f))
                Text(formatShareBytes(shareStorageBytes(item)), style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun ShareDetailDialog(
    client: OwnwardClient,
    share: ShareAdminItem,
    onDismiss: () -> Unit,
    onOpenRoute: (AppRoute) -> Unit,
    onUpdated: (ShareAdminItem) -> Unit,
    onDeleteTagged: (ShareAdminItem) -> Unit,
    onDeleted: (String) -> Unit,
) {
    var item by remember(share.id) { mutableStateOf(share) }
    var titleDraft by remember(share.id) { mutableStateOf(share.title) }
    var editingTitle by remember(share.id) { mutableStateOf(false) }
    var showPasscode by remember(share.id) { mutableStateOf(false) }
    var expiryDateDraft by remember(share.id) { mutableStateOf(defaultCustomExpiryDate(share)) }
    var busy by remember { mutableStateOf(false) }
    var feedback by remember { mutableStateOf<String?>(null) }
    var pendingRollback by remember { mutableStateOf<ShareRevisionItem?>(null) }
    var confirmDelete by remember { mutableStateOf(false) }
    val clipboard = LocalClipboardManager.current
    val uriHandler = LocalUriHandler.current
    val scope = rememberCoroutineScope()

    fun patch(body: JsonObject, onDone: () -> Unit = {}) {
        if (busy) return
        busy = true
        scope.launch {
            try {
                val res = client.updateShare(item.id, body)
                if (res.ok && res.share != null) {
                    item = res.share
                    titleDraft = res.share.title
                    expiryDateDraft = defaultCustomExpiryDate(res.share)
                    onUpdated(res.share)
                    feedback = if (res.generatedPasscode == true) tr("已更新并生成新访问码", "Updated with new passcode") else tr("已更新", "Updated")
                    onDone()
                } else {
                    feedback = res.msg.ifBlank { tr("更新失败", "Update failed") }
                }
            } catch (e: Exception) {
                if (e is CancellationException) throw e
                feedback = e.message ?: tr("更新失败", "Update failed")
            } finally {
                busy = false
            }
        }
    }

    val valInfo = shareValidityInfo(item)
    val expDay = formatShareExpiryDate(item.expiresAt)
    val hasDirectCode = item.visibility == "passcode" && !item.passcode.isNullOrEmpty()
    AlertDialog(
        onDismissRequest = { if (!busy) onDismiss() },
        title = {
            if (editingTitle) {
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                    OutlinedTextField(value = titleDraft, onValueChange = { titleDraft = it }, singleLine = true, modifier = Modifier.weight(1f))
                    TextButton(
                        enabled = !busy && titleDraft.trim().isNotEmpty(),
                        onClick = { patch(buildJsonObject { put("title", titleDraft.trim()) }) { editingTitle = false } },
                    ) { Text(tr("保存", "Save")) }
                }
            } else {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Text(item.title.ifBlank { item.slug }, style = MaterialTheme.typography.titleMedium, maxLines = 2, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f))
                    TextButton(onClick = { titleDraft = item.title; editingTitle = true }) { Text(tr("改名", "Rename"), style = MaterialTheme.typography.labelSmall) }
                }
            }
        },
        text = {
            Column(
                Modifier.fillMaxWidth().heightIn(max = 440.dp).verticalScroll(rememberScrollState()),
                verticalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                if (!feedback.isNullOrBlank()) {
                    Text(feedback.orEmpty(), style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.primary)
                }
                if (item.summary.isNotBlank()) {
                    Text(item.summary, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                }
                val expText = if (expDay.isNotEmpty()) "${valInfo.text} ($expDay)" else valInfo.text
                Text(
                    "v${shareRevisionOf(item)} · ${formatShareBytes(shareStorageBytes(item))} · $expText",
                    style = MaterialTheme.typography.labelSmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
                FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                    OutlinedButton(onClick = {
                        val target = sharePreviewUrl(item, client.absUrl(""))
                        runCatching { uriHandler.openUri(target) }.onFailure { feedback = tr("无法打开链接", "Could not open link") }
                    }) { Text(tr("预览", "Preview"), style = MaterialTheme.typography.labelSmall) }
                    OutlinedButton(onClick = {
                        clipboard.setText(AnnotatedString(shareDirectUrl(item)))
                        feedback = if (hasDirectCode) tr("已复制带码直达链接", "Direct link copied") else tr("已复制链接", "Link copied")
                    }) { Text(if (hasDirectCode) tr("复制直达链接", "Copy direct link") else tr("复制链接", "Copy link"), style = MaterialTheme.typography.labelSmall) }
                    OutlinedButton(onClick = {
                        clipboard.setText(AnnotatedString(formatShareCopyBundle(item)))
                        feedback = tr("已复制分享文案", "Share bundle copied")
                    }) { Text(tr("复制文案", "Copy bundle"), style = MaterialTheme.typography.labelSmall) }
                    if (hasDirectCode) {
                        OutlinedButton(onClick = {
                            clipboard.setText(AnnotatedString(sharePlainUrl(item)))
                            feedback = tr("已复制纯链接", "Plain link copied")
                        }) { Text(tr("纯链", "Plain link"), style = MaterialTheme.typography.labelSmall) }
                    }
                    item.source?.taskId?.takeIf { it.isNotBlank() }?.let { tid ->
                        OutlinedButton(onClick = { onOpenRoute(AppRoute.Item(tid, "chat")) }) {
                            Text(tr("原会话", "Source"), style = MaterialTheme.typography.labelSmall)
                        }
                    } ?: item.source?.threadId?.takeIf { it.isNotBlank() }?.let { th ->
                        OutlinedButton(onClick = { onOpenRoute(AppRoute.Item("as:$th", "chat")) }) {
                            Text(tr("原主对话", "Main chat"), style = MaterialTheme.typography.labelSmall)
                        }
                    }
                }
                HorizontalDivider()
                Text(tr("可见性", "Visibility"), style = MaterialTheme.typography.labelMedium, fontWeight = FontWeight.SemiBold)
                FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                    listOf(
                        "private" to tr("私密", "Private"),
                        "passcode" to tr("凭码", "Passcode"),
                        "link" to tr("免登", "Link"),
                    ).forEach { (vis, label) ->
                        FilterChip(
                            selected = item.visibility == vis,
                            enabled = !busy,
                            onClick = { if (item.visibility != vis) patch(buildJsonObject { put("visibility", vis) }) },
                            label = { Text(label) },
                        )
                    }
                }
                if (item.visibility == "passcode") {
                    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                        Text(tr("访问码：", "Passcode: "), style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                        val code = item.passcode.orEmpty()
                        if (code.isNotEmpty()) {
                            Text(if (showPasscode) code else "••••••", fontFamily = FontFamily.Monospace, style = MaterialTheme.typography.bodySmall)
                            TextButton(onClick = { showPasscode = !showPasscode }, contentPadding = PaddingValues(horizontal = 4.dp)) {
                                Text(if (showPasscode) tr("隐藏", "Hide") else tr("显示", "Show"), style = MaterialTheme.typography.labelSmall)
                            }
                            TextButton(onClick = {
                                clipboard.setText(AnnotatedString(code))
                                feedback = tr("已复制访问码", "Passcode copied")
                            }, contentPadding = PaddingValues(horizontal = 4.dp)) { Text(tr("复制", "Copy"), style = MaterialTheme.typography.labelSmall) }
                        } else {
                            Text(tr("仅存哈希（重置后可带码）", "Hash only (reset to embed)"), style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                        }
                        TextButton(enabled = !busy, onClick = { patch(buildJsonObject { put("resetPasscode", true) }) }, contentPadding = PaddingValues(horizontal = 4.dp)) {
                            Text(tr("重置", "Reset"), style = MaterialTheme.typography.labelSmall, color = ownwardColors.Warn)
                        }
                    }
                }
                Text(tr("有效期", "Validity"), style = MaterialTheme.typography.labelMedium, fontWeight = FontWeight.SemiBold)
                FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                    listOf(
                        1 to tr("1 天", "1d"),
                        7 to tr("7 天", "7d"),
                        30 to tr("30 天", "30d"),
                        90 to tr("90 天", "90d"),
                    ).forEach { (days, label) ->
                        OutlinedButton(enabled = !busy, onClick = { patch(buildJsonObject { put("expiresDays", days) }) }) {
                            Text(label, style = MaterialTheme.typography.labelSmall)
                        }
                    }
                    OutlinedButton(enabled = !busy && item.expiresAt != null, onClick = { patch(buildJsonObject { put("permanent", true) }) }) {
                        Text(tr("永久", "Permanent"), style = MaterialTheme.typography.labelSmall)
                    }
                }
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                    OutlinedTextField(
                        value = expiryDateDraft,
                        onValueChange = { expiryDateDraft = it },
                        singleLine = true,
                        enabled = !busy,
                        placeholder = { Text("YYYY-MM-DD", style = MaterialTheme.typography.labelSmall) },
                        label = { Text(tr("指定到期日期", "Custom expiry date"), style = MaterialTheme.typography.labelSmall) },
                        modifier = Modifier.weight(1f),
                    )
                    OutlinedButton(
                        enabled = !busy && expiryDateDraft.trim().isNotEmpty(),
                        onClick = {
                            val err = validateShareCustomDate(expiryDateDraft)
                            if (err != null) {
                                feedback = err
                            } else {
                                patch(buildJsonObject { put("expiresAt", expiryDateDraft.trim()) })
                            }
                        },
                    ) { Text(tr("保存", "Save"), style = MaterialTheme.typography.labelSmall) }
                }
                if (item.revisions.isNotEmpty()) {
                    HorizontalDivider()
                    Text(tr("历史版本 (${item.revisions.size})", "Revisions (${item.revisions.size})"), style = MaterialTheme.typography.labelMedium, fontWeight = FontWeight.SemiBold)
                    item.revisions.forEach { rev ->
                        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                            Column(Modifier.weight(1f)) {
                                Text("v${rev.revision} · ${formatShareBytes(rev.bytes)}", style = MaterialTheme.typography.bodySmall, fontWeight = FontWeight.Medium)
                                if (!rev.changeNote.isNullOrBlank()) {
                                    Text(rev.changeNote, style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 2)
                                }
                            }
                            TextButton(enabled = !busy, onClick = { pendingRollback = rev }) {
                                Text(tr("回滚", "Rollback"), style = MaterialTheme.typography.labelSmall)
                            }
                        }
                    }
                }
            }
        },
        confirmButton = { TextButton(onClick = onDismiss) { Text(tr("完成", "Done")) } },
        dismissButton = {
            TextButton(enabled = !busy, onClick = { confirmDelete = true }) {
                Text(tr("删除", "Delete"), color = ownwardColors.Danger)
            }
        },
    )

    pendingRollback?.let { rev ->
        AlertDialog(
            onDismissRequest = { if (!busy) pendingRollback = null },
            title = { Text(tr("确认回滚到 v${rev.revision}？", "Rollback to v${rev.revision}?")) },
            confirmButton = {
                Button(enabled = !busy, onClick = {
                    busy = true
                    scope.launch {
                        try {
                            val res = client.rollbackShare(item.id, rev.revision)
                            if (res.ok && res.share != null) {
                                item = res.share
                                titleDraft = res.share.title
                                onUpdated(res.share)
                                feedback = tr("已回滚到 v${rev.revision}", "Rolled back to v${rev.revision}")
                            } else {
                                feedback = res.msg.ifBlank { tr("回滚失败", "Rollback failed") }
                            }
                        } catch (e: Exception) {
                            if (e is CancellationException) throw e
                            feedback = e.message ?: tr("回滚失败", "Rollback failed")
                        } finally {
                            busy = false
                            pendingRollback = null
                        }
                    }
                }) { Text(tr("回滚", "Rollback")) }
            },
            dismissButton = { TextButton(onClick = { pendingRollback = null }) { Text(tr("取消", "Cancel")) } },
        )
    }

    if (confirmDelete) {
        AlertDialog(
            onDismissRequest = { if (!busy) confirmDelete = false },
            title = { Text(tr("确定删除这个分享吗？", "Delete this share?")) },
            text = { Text(tr("删除后原链接与历史快照都会失效，无法恢复。", "The link and snapshots will be permanently removed.")) },
            confirmButton = {
                Button(
                    enabled = !busy,
                    colors = ButtonDefaults.buttonColors(containerColor = ownwardColors.Danger),
                    onClick = {
                        if (item.stateTag.isNotBlank()) {
                            confirmDelete = false
                            onDeleteTagged(item)
                            return@Button
                        }
                        // 只有旧版服务未返回 stateTag 时，保留原有详情单条删除。
                        busy = true
                        scope.launch {
                            try {
                                val res = client.deleteShare(item.id)
                                if (res.ok) {
                                    confirmDelete = false
                                    onDeleted(item.id)
                                } else {
                                    feedback = res.msg.ifBlank { tr("删除失败", "Delete failed") }
                                    confirmDelete = false
                                }
                            } catch (e: Exception) {
                                if (e is CancellationException) throw e
                                feedback = e.message ?: tr("删除失败", "Delete failed")
                                confirmDelete = false
                            } finally {
                                busy = false
                            }
                        }
                    },
                ) { Text(tr("删除", "Delete")) }
            },
            dismissButton = { TextButton(onClick = { confirmDelete = false }) { Text(tr("取消", "Cancel")) } },
        )
    }
}

@Composable
private fun NoteFileRow(f: VaultNoteFile, isPinned: Boolean, onClick: () -> Unit) {
    val now = System.currentTimeMillis()
    Surface(
        shape = RoundedCornerShape(12.dp),
        color = ownwardColors.Surface1,
        modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 3.dp).clickable(onClick = onClick),
    ) {
        Row(Modifier.padding(horizontal = 12.dp, vertical = 10.dp), verticalAlignment = Alignment.CenterVertically) {
            Column(Modifier.weight(1f)) {
                Text(f.name, style = MaterialTheme.typography.bodyMedium, fontWeight = FontWeight.Medium, maxLines = 1, overflow = TextOverflow.Ellipsis)
                if (f.dir.isNotEmpty()) {
                    Text(f.dir, style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 1, overflow = TextOverflow.Ellipsis)
                }
            }
            if (isPinned) {
                Icon(Icons.Filled.PushPin, null, tint = MaterialTheme.colorScheme.primary, modifier = Modifier.padding(end = 6.dp))
            }
            if (f.mtime > 0) {
                Text(ageText(f.mtime, now), style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun NoteDetailScreen(
    client: OwnwardClient,
    path: String,
    onBack: () -> Unit,
) {
    var rawText by remember { mutableStateOf("") }
    var draftText by rememberSaveable(path) { mutableStateOf("") }
    var baseMtime by remember { mutableLongStateOf(0L) }
    var isPinned by remember { mutableStateOf(false) }
    var editing by rememberSaveable(path) { mutableStateOf(false) }
    var saving by remember { mutableStateOf(false) }
    var loading by remember { mutableStateOf(true) }
    var error by remember { mutableStateOf<String?>(null) }
    val snackbar = remember { SnackbarHostState() }
    val scope = rememberCoroutineScope()

    val title = remember(path) {
        val last = path.substringAfterLast('/')
        if (last.endsWith(".md")) last.dropLast(3) else last
    }

    suspend fun load() = coroutineScope {
        loading = true
        val pDef = async { runCatching { client.vaultPrefs() }.getOrNull() }
        try {
            val r = client.vaultFile(path)
            if (!r.ok) {
                error = r.msg.ifBlank { tr("笔记读取失败", "Failed to read note") }
            } else {
                rawText = r.text
                draftText = r.text
                baseMtime = r.mtime
                error = null
            }
        } catch (e: Exception) {
            if (e is CancellationException) throw e
            error = e.message
        }
        pDef.await()?.takeIf { it.ok }?.let { isPinned = path in it.pinned }
        loading = false
    }

    LaunchedEffect(path) { load() }

    fun togglePin() {
        val target = !isPinned
        scope.launch {
            runCatching { client.vaultTogglePin(path, target) }.getOrNull()?.takeIf { it.ok }?.let { r ->
                isPinned = path in r.pinned
                snackbar.showSnackbar(if (isPinned) tr("已收藏", "Pinned") else tr("已取消收藏", "Unpinned"))
            }
        }
    }

    fun save() {
        if (saving) return
        saving = true
        scope.launch {
            try {
                val r = client.vaultSave(path, draftText, baseMtime)
                if (!r.ok) {
                    val msg = if (r.code == "VAULT_CONFLICT") {
                        tr("磁盘上的笔记已被修改，为防覆盖已停止保存，请返回重进核对。", "Note changed on disk; save aborted to prevent overwrite.")
                    } else {
                        r.msg.ifBlank { tr("保存失败", "Save failed") }
                    }
                    snackbar.showSnackbar(msg)
                } else {
                    rawText = draftText
                    baseMtime = r.mtime
                    editing = false
                    snackbar.showSnackbar(tr("已保存", "Saved"))
                }
            } catch (e: Exception) {
                if (e is CancellationException) throw e
                snackbar.showSnackbar(e.message ?: tr("保存失败", "Save failed"))
            } finally {
                saving = false
            }
        }
    }

    Scaffold(
        containerColor = MaterialTheme.colorScheme.background,
        snackbarHost = { SnackbarHost(snackbar) },
        topBar = {
            Column(Modifier.glassBar()) {
                TopAppBar(
                    title = { Text(title, fontWeight = FontWeight.Bold, maxLines = 1, overflow = TextOverflow.Ellipsis) },
                    navigationIcon = {
                        IconButton(onClick = onBack) { Icon(Icons.AutoMirrored.Filled.ArrowBack, tr("返回", "Back")) }
                    },
                    actions = {
                        IconButton(onClick = ::togglePin) {
                            Icon(
                                if (isPinned) Icons.Filled.PushPin else Icons.Outlined.PushPin,
                                if (isPinned) tr("取消收藏", "Unpin") else tr("收藏", "Pin"),
                            )
                        }
                        if (!loading && error == null) {
                            if (editing) {
                                TextButton(onClick = ::save, enabled = !saving && draftText != rawText) {
                                    Text(if (saving) tr("保存中…", "Saving…") else tr("保存", "Save"))
                                }
                            } else {
                                TextButton(onClick = { draftText = rawText; editing = true }) {
                                    Text(tr("编辑", "Edit"))
                                }
                            }
                        }
                    },
                    colors = TopAppBarDefaults.topAppBarColors(containerColor = Color.Transparent),
                )
            }
        },
    ) { padding ->
        when {
            loading -> Box(Modifier.fillMaxSize().padding(padding), contentAlignment = Alignment.Center) {
                CircularProgressIndicator()
            }
            error != null -> Column(
                Modifier.fillMaxSize().padding(padding).padding(24.dp),
                verticalArrangement = Arrangement.spacedBy(12.dp),
                horizontalAlignment = Alignment.CenterHorizontally,
            ) {
                Text(error ?: "", color = ownwardColors.Danger)
                Button(onClick = { scope.launch { load() } }) { Text(tr("重试", "Retry")) }
            }
            editing -> OutlinedTextField(
                value = draftText,
                onValueChange = { draftText = it },
                textStyle = TextStyle(fontFamily = FontFamily.Monospace, fontSize = 14.sp),
                modifier = Modifier.fillMaxSize().padding(padding).padding(12.dp),
            )
            else -> {
                val parsed = remember(rawText) { stripNoteFrontmatter(rawText) }
                Column(
                    Modifier.fillMaxSize().padding(padding).verticalScroll(rememberScrollState()).padding(16.dp),
                    verticalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    if (parsed.props.isNotEmpty()) {
                        Row(
                            Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),
                            horizontalArrangement = Arrangement.spacedBy(6.dp),
                        ) {
                            parsed.props.forEach { (k, v) ->
                                Surface(shape = RoundedCornerShape(999.dp), color = ownwardColors.Surface1) {
                                    Text("$k: $v", style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.padding(horizontal = 8.dp, vertical = 4.dp))
                                }
                            }
                        }
                    }
                    SelectionContainer {
                        MarkdownText(parsed.body)
                    }
                }
            }
        }
    }
}
