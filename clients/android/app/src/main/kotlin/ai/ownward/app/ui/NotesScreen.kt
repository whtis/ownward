package ai.ownward.app.ui

import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.filled.Clear
import androidx.compose.material.icons.filled.PushPin
import androidx.compose.material.icons.filled.Search
import androidx.compose.material.icons.outlined.PushPin
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Scaffold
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
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import ai.ownward.app.data.OwnwardClient
import ai.ownward.app.data.VaultNoteFile
import ai.ownward.app.data.VaultSearchHit
import ai.ownward.app.ui.theme.ownwardColors
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun NotesScreen(
    client: OwnwardClient,
    onBack: () -> Unit,
    onOpenNote: (String) -> Unit,
) {
    var files by remember { mutableStateOf<List<VaultNoteFile>>(emptyList()) }
    var pinned by remember { mutableStateOf<List<String>>(emptyList()) }
    var recentPaths by remember { mutableStateOf<List<String>>(emptyList()) }
    var query by rememberSaveable { mutableStateOf("") }
    var searchHits by remember { mutableStateOf<List<VaultSearchHit>>(emptyList()) }
    var searchingFullText by remember { mutableStateOf(false) }
    var loading by remember { mutableStateOf(true) }
    var error by remember { mutableStateOf<String?>(null) }

    suspend fun load() = coroutineScope {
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
        }
        loading = false
    }

    LaunchedEffect(Unit) { load() }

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

    Scaffold(
        containerColor = MaterialTheme.colorScheme.background,
        topBar = {
            Column(Modifier.glassBar()) {
                TopAppBar(
                    title = { Text(tr("笔记库", "Notes"), fontWeight = FontWeight.Bold) },
                    navigationIcon = {
                        IconButton(onClick = onBack) { Icon(Icons.AutoMirrored.Filled.ArrowBack, tr("返回", "Back")) }
                    },
                    colors = TopAppBarDefaults.topAppBarColors(containerColor = Color.Transparent),
                )
                OutlinedTextField(
                    value = query,
                    onValueChange = { query = it },
                    singleLine = true,
                    placeholder = { Text(tr("搜索笔记标题或正文…", "Search note titles or content…")) },
                    leadingIcon = { Icon(Icons.Filled.Search, null) },
                    trailingIcon = {
                        if (query.isNotEmpty()) {
                            IconButton(onClick = { query = "" }) { Icon(Icons.Filled.Clear, tr("清空", "Clear")) }
                        }
                    },
                    shape = RoundedCornerShape(12.dp),
                    modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 6.dp),
                )
                ErrorBanner(error)
            }
        },
    ) { padding ->
        if (loading && files.isEmpty()) {
            Box(Modifier.fillMaxSize().padding(padding), contentAlignment = Alignment.Center) {
                CircularProgressIndicator()
            }
            return@Scaffold
        }
        LazyColumn(
            Modifier.fillMaxSize().hazeContent(),
            contentPadding = PaddingValues(top = padding.calculateTopPadding() + 4.dp, bottom = padding.calculateBottomPadding() + 24.dp),
        ) {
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
                            else tr("正文命中 (${searchHits.size})", "Content matches (${searchHits.size})")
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
        }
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
