package ai.ownward.app.ui

import android.net.Uri
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.PickVisualMediaRequest
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.filled.Add
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.FilterChip
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.PrimaryTabRow
import androidx.compose.material3.Scaffold
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.Surface
import androidx.compose.material3.Tab
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBar
import androidx.compose.material3.TopAppBarDefaults
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import ai.ownward.app.data.ActiveEngineSpec
import ai.ownward.app.data.AssistantUpload
import ai.ownward.app.data.ImageEncoder
import ai.ownward.app.data.OutImage
import ai.ownward.app.data.OwnwardClient
import ai.ownward.app.data.ReadUploadResult
import ai.ownward.app.data.RoleDetailResponse
import ai.ownward.app.data.RoleSessionItem
import ai.ownward.app.data.RoleSessionsResponse
import ai.ownward.app.data.StateSnapshot
import ai.ownward.app.data.UploadLimits
import ai.ownward.app.data.UploadReader
import ai.ownward.app.ui.theme.ownwardColors
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.launch

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun RoleHubScreen(
    client: OwnwardClient,
    roleId: String,
    onBack: () -> Unit,
    onOpenTask: (String) -> Unit,
    onOpenDispatchRole: (String) -> Unit,
) {
    var tabIndex by rememberSaveable { mutableIntStateOf(0) }
    var detail by remember { mutableStateOf<RoleDetailResponse?>(null) }
    var sessions by remember { mutableStateOf<RoleSessionsResponse?>(null) }
    var loading by remember { mutableStateOf(true) }
    var error by remember { mutableStateOf<String?>(null) }
    var showArchived by rememberSaveable { mutableStateOf(false) }
    var sendCont by rememberSaveable { mutableStateOf(true) }
    var input by rememberSaveable { mutableStateOf("") }
    var pendingImages by remember(roleId) { mutableStateOf<List<Pair<Uri, OutImage>>>(emptyList()) }
    var uploadScope by remember(roleId) { mutableStateOf<String?>(null) }
    var pendingUploads by remember(roleId) { mutableStateOf<List<AssistantUpload>>(emptyList()) }
    var uploadingCount by remember(roleId) { mutableStateOf(0) }
    var newEngine by remember(roleId) { mutableStateOf<ActiveEngineSpec?>(null) }
    var engineState by remember(client) { mutableStateOf<StateSnapshot?>(null) }
    var sending by remember { mutableStateOf(false) }
    val snackbar = remember { SnackbarHostState() }
    val scope = rememberCoroutineScope()
    val context = LocalContext.current

    val photoPicker = rememberLauncherForActivityResult(
        ActivityResultContracts.PickMultipleVisualMedia(ImageEncoder.MAX_IMAGES),
    ) { uris ->
        if (uris.isEmpty()) return@rememberLauncherForActivityResult
        scope.launch {
            val encoded = uris.mapNotNull { uri -> ImageEncoder.fromUri(context, uri)?.let { uri to it } }
            pendingImages = (pendingImages + encoded).take(ImageEncoder.MAX_IMAGES)
            if (encoded.size < uris.size) {
                snackbar.showSnackbar(tr("部分图片读取失败或超过 5MB", "Some images could not be read or exceed 5 MB"))
            }
        }
    }

    val filePicker = rememberLauncherForActivityResult(
        ActivityResultContracts.OpenMultipleDocuments(),
    ) { uris ->
        if (uris.isEmpty()) return@rememberLauncherForActivityResult
        scope.launch {
            val activeScope = uploadScope ?: UploadLimits.newDraftScope().also { uploadScope = it }
            uploadingCount += uris.size
            try {
                for (uri in uris) {
                    try {
                        val existingBytes = pendingUploads.sumOf { it.bytes }
                        when (val read = UploadReader.fromUri(context, uri, pendingUploads.size, existingBytes)) {
                            is ReadUploadResult.Error -> snackbar.showSnackbar(read.message)
                            is ReadUploadResult.Ok -> {
                                val res = client.uploadFile(activeScope, read.name, read.bytes)
                                pendingUploads = pendingUploads.filterNot { it.name == res.name } + AssistantUpload(res.name, res.bytes)
                            }
                        }
                    } catch (e: Exception) {
                        if (e is CancellationException) throw e
                        snackbar.showSnackbar(e.message ?: tr("附件上传失败", "Attachment upload failed"))
                    } finally {
                        uploadingCount = (uploadingCount - 1).coerceAtLeast(0)
                    }
                }
            } catch (e: CancellationException) {
                uploadingCount = 0
                throw e
            }
        }
    }

    fun removeUpload(fileName: String) {
        val sc = uploadScope ?: return
        scope.launch {
            runCatching { client.removeUpload(sc, fileName) }
                .onSuccess { pendingUploads = pendingUploads.filterNot { it.name == fileName } }
                .onFailure { snackbar.showSnackbar(it.message ?: tr("移除失败", "Failed to remove")) }
        }
    }

    suspend fun load() = coroutineScope {
        loading = true
        val dDef = async { runCatching { client.roleDetail(roleId) }.getOrNull() }
        try {
            sessions = client.roleSessions(roleId)
            error = null
        } catch (e: Exception) {
            if (e is CancellationException) throw e
            error = e.message
        }
        detail = dDef.await()
        loading = false
    }

    LaunchedEffect(roleId) { load() }

    val roleName = detail?.role?.name?.takeIf { it.isNotEmpty() }
        ?: sessions?.roles?.firstOrNull { it.roleId == roleId }?.roleName?.takeIf { it.isNotEmpty() }
        ?: roleId
    val activeTaskId = sessions?.roles?.firstOrNull { it.roleId == roleId }?.activeTaskId.orEmpty()
    val mainTaskId = detail?.role?.mainTaskId ?: sessions?.roles?.firstOrNull { it.roleId == roleId }?.mainTaskId.orEmpty()

    val allItems = sessions?.items.orEmpty()
    val continuable = remember(allItems, activeTaskId, mainTaskId) {
        if (activeTaskId.isNotEmpty() && activeTaskId != mainTaskId) {
            allItems.firstOrNull { it.id == activeTaskId && it.kind != "role-main" }
        } else {
            allItems.firstOrNull { !it.archived && it.kind != "role-main" }
        }
    }
    val effectiveCont = continuable != null && sendCont
    // 续聊按目标会话实际引擎和账号取数，不借用旁边新派的选项。
    val continueId = continuable?.id?.takeIf { effectiveCont }
    var bound by remember(client, continueId) { mutableStateOf<ActiveEngineSpec?>(null) }
    Poller(key = client) {
        engineState = runCatching { client.state() }.getOrNull()
        60_000L
    }
    if (continueId != null) {
        Poller(key = client to continueId) {
            bound = runCatching { client.devMessages(continueId, tail = 0).quotaEngine() }.getOrNull()
            60_000L
        }
    }
    val defaultEngine = engineState?.roleDefault(detail?.role)
    val fast = rememberCodexFast(client)
    val fastEngine = if (effectiveCont) bound else newEngine ?: defaultEngine
    val defaultEngineLabel = defaultEngine?.pickerLabel
    val quota = rememberQuota(
        client, if (effectiveCont) bound else newEngine ?: defaultEngine, engineState?.timezone,
        verifiedSession = effectiveCont,
    )
    val liveSessions = remember(allItems) { allItems.filter { !it.archived && it.kind != "role-main" } }
    val archivedSessions = remember(allItems) { allItems.filter { it.archived && it.kind != "role-main" } }
    val activeBanner = remember(allItems, activeTaskId, mainTaskId) {
        if (activeTaskId.isNotEmpty() && activeTaskId != mainTaskId) {
            allItems.firstOrNull { it.id == activeTaskId }
        } else {
            liveSessions.firstOrNull { it.status == "running" }
        }
    }

    fun submit() {
        if (client.codexFast.state.value.blocksSend(fastEngine?.provider)) return
        val trimmed = input.trim()
        val imgs = pendingImages.map { it.second }
        val sc = uploadScope?.takeIf { pendingUploads.isNotEmpty() }
        if ((trimmed.isEmpty() && imgs.isEmpty() && sc == null) || sending || uploadingCount > 0) return
        if (!effectiveCont && trimmed.isEmpty()) {
            scope.launch {
                snackbar.showSnackbar(
                    if (sc != null) tr("光有附件不知道要办什么：说一句话再发", "Add a short note with the files before sending")
                    else tr("光有图不知道要办什么：说一句话再发", "Add a short note with the image before sending"),
                )
            }
            return
        }
        sending = true
        scope.launch {
            try {
                if (effectiveCont) {
                    val r = client.devSend(continuable.id, trimmed, images = imgs, uploadScope = sc)
                    if (!r.ok) snackbar.showSnackbar(r.msg.ifBlank { tr("没发出去", "Not sent") })
                    else {
                        input = ""
                        pendingImages = emptyList()
                        pendingUploads = emptyList()
                        uploadScope = null
                        onOpenTask(continuable.id)
                    }
                } else {
                    val r = client.assistantDispatchRole(roleId, trimmed, engine = newEngine, images = imgs, uploadScope = sc)
                    if (!r.ok) snackbar.showSnackbar(r.msg.ifBlank { tr("没派出去", "Not dispatched") })
                    else {
                        input = ""
                        pendingImages = emptyList()
                        pendingUploads = emptyList()
                        uploadScope = null
                        newEngine = null
                        val tid = r.taskId.orEmpty()
                        if (tid.isNotEmpty()) onOpenTask(tid) else load()
                    }
                }
            } catch (e: Exception) {
                if (e is CancellationException) throw e
                snackbar.showSnackbar(e.message ?: tr("操作失败", "Action failed"))
            } finally {
                sending = false
            }
        }
    }

    Scaffold(
        containerColor = MaterialTheme.colorScheme.background,
        snackbarHost = { SnackbarHost(snackbar) },
        topBar = {
            Column(Modifier.glassBar()) {
                TopAppBar(
                    title = {
                        Column {
                            Text(roleName, fontWeight = FontWeight.Bold, maxLines = 1, overflow = TextOverflow.Ellipsis)
                            detail?.role?.primaryProject?.takeIf { it.isNotEmpty() }?.let { proj ->
                                Text(proj, style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 1)
                            }
                        }
                    },
                    navigationIcon = {
                        IconButton(onClick = onBack) { Icon(Icons.AutoMirrored.Filled.ArrowBack, tr("返回", "Back")) }
                    },
                    actions = {
                        IconButton(onClick = { onOpenDispatchRole(roleId) }) {
                            Icon(Icons.Filled.Add, tr("完整派发表单", "Full dispatch form"))
                        }
                    },
                    colors = TopAppBarDefaults.topAppBarColors(containerColor = Color.Transparent),
                )
                PrimaryTabRow(selectedTabIndex = tabIndex, containerColor = Color.Transparent) {
                    Tab(selected = tabIndex == 0, onClick = { tabIndex = 0 }, text = { Text(tr("角色对话", "Sessions")) })
                    Tab(selected = tabIndex == 1, onClick = { tabIndex = 1 }, text = { Text(tr("记忆摘要", "Memory")) })
                }
                ErrorBanner(error)
            }
        },
        bottomBar = {
            Column(Modifier.glassBar()) {
                if (continuable != null) {
                    Row(
                        Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 4.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        FilterChip(
                            selected = effectiveCont,
                            onClick = { sendCont = true },
                            label = { Text(tr("续聊", "Continue"), style = MaterialTheme.typography.labelSmall) },
                        )
                        FilterChip(
                            selected = !effectiveCont,
                            onClick = { sendCont = false },
                            label = { Text(tr("新派", "New"), style = MaterialTheme.typography.labelSmall) },
                        )
                        if (effectiveCont) {
                            Text(
                                tr("目标：${continuable.askTitle ?: continuable.title}", "To: ${continuable.askTitle ?: continuable.title}"),
                                style = MaterialTheme.typography.labelSmall,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                                modifier = Modifier.weight(1f),
                            )
                        } else {
                            Spacer(Modifier.weight(1f))
                            DraftEnginePicker(client, newEngine, defaultLabel = defaultEngineLabel) { newEngine = it }
                        }
                    }
                } else {
                    Row(
                        Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 2.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        Text(
                            tr("开启独立新会话", "Starts a new session"),
                            style = MaterialTheme.typography.labelSmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                            modifier = Modifier.weight(1f),
                        )
                        DraftEnginePicker(client, newEngine, defaultLabel = defaultEngineLabel) { newEngine = it }
                    }
                }
                OwnwardComposer(
                    quota = quota,
                    tools = {
                        if (fastEngine?.provider == "codex") Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                            Text(fastEngine.model.ifBlank { "Codex" }, modifier = Modifier.weight(1f), maxLines = 1,
                                overflow = TextOverflow.Ellipsis, style = MaterialTheme.typography.labelSmall)
                            CodexFastButton(client, fast, fastEngine.model, !sending) { snackbar.showSnackbar(it) }
                        }
                    },
                    input = input,
                    onInput = { input = it },
                    pendingImages = pendingImages,
                    onRemoveImage = { uri -> pendingImages = pendingImages.filterNot { it.first == uri } },
                    onPickImages = { photoPicker.launch(PickVisualMediaRequest(ActivityResultContracts.PickVisualMedia.ImageOnly)) },
                    canSend = !sending && !fast.blocksSend(fastEngine?.provider),
                    busy = sending,
                    placeholder = if (effectiveCont) tr("继续在当前会话跟 $roleName 说…", "Continue chatting with $roleName…")
                    else tr("派新事项给 $roleName…", "Dispatch new work to $roleName…"),
                    onSend = ::submit,
                    pendingUploads = pendingUploads,
                    uploadingCount = uploadingCount,
                    onRemoveUpload = ::removeUpload,
                    onPickFiles = { filePicker.launch(arrayOf("*/*")) },
                )
            }
        },
    ) { padding ->
        if (loading && sessions == null) {
            Box(Modifier.fillMaxSize().padding(padding), contentAlignment = Alignment.Center) {
                CircularProgressIndicator()
            }
            return@Scaffold
        }
        if (tabIndex == 0) {
            LazyColumn(
                Modifier.fillMaxSize().hazeContent(),
                contentPadding = PaddingValues(top = padding.calculateTopPadding() + 8.dp, bottom = padding.calculateBottomPadding() + 16.dp),
            ) {
                if (activeBanner != null) {
                    item(key = "active-banner") {
                        Surface(
                            shape = RoundedCornerShape(12.dp),
                            color = ownwardColors.Success.copy(alpha = 0.12f),
                            border = BorderStroke(1.dp, ownwardColors.Success.copy(alpha = 0.35f)),
                            modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 6.dp).clickable { onOpenTask(activeBanner.id) },
                        ) {
                            Row(Modifier.padding(12.dp), verticalAlignment = Alignment.CenterVertically) {
                                Box(Modifier.size(8.dp).background(ownwardColors.Success, CircleShape))
                                Spacer(Modifier.width(8.dp))
                                Column(Modifier.weight(1f)) {
                                    Text(tr("正在推进", "Active now"), style = MaterialTheme.typography.labelSmall, color = ownwardColors.Success, fontWeight = FontWeight.Bold)
                                    Text(activeBanner.askTitle ?: activeBanner.title.ifEmpty { activeBanner.id }, style = MaterialTheme.typography.bodyMedium, fontWeight = FontWeight.SemiBold, maxLines = 1, overflow = TextOverflow.Ellipsis)
                                }
                                Text(tr("继续会话 ›", "Continue ›"), style = MaterialTheme.typography.labelMedium, color = ownwardColors.Success, fontWeight = FontWeight.SemiBold)
                            }
                        }
                    }
                }
                if (liveSessions.isEmpty() && archivedSessions.isEmpty()) {
                    item(key = "empty") {
                        Text(
                            tr("还没有与 $roleName 的会话，直接在下方输入即可发起。", "No sessions with $roleName yet. Type below to start one."),
                            style = MaterialTheme.typography.bodyMedium,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                            modifier = Modifier.padding(24.dp),
                        )
                    }
                } else {
                    if (liveSessions.isNotEmpty()) {
                        item(key = "hdr-live") { SectionHeader(tr("最近会话 (${liveSessions.size})", "Recent sessions (${liveSessions.size})")) }
                        items(liveSessions, key = { "live-" + it.id }) { s ->
                            RoleSessionRow(s) { onOpenTask(s.id) }
                        }
                    }
                    if (archivedSessions.isNotEmpty()) {
                        item(key = "hdr-arch") {
                            Row(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 4.dp), verticalAlignment = Alignment.CenterVertically) {
                                TextButton(onClick = { showArchived = !showArchived }) {
                                    Text(
                                        if (showArchived) tr("收起归档会话 (${archivedSessions.size})", "Hide archived (${archivedSessions.size})")
                                        else tr("展开已归档会话 (${archivedSessions.size})", "Show archived (${archivedSessions.size})"),
                                        style = MaterialTheme.typography.labelMedium,
                                    )
                                }
                            }
                        }
                        if (showArchived) {
                            items(archivedSessions, key = { "arch-" + it.id }) { s ->
                                RoleSessionRow(s) { onOpenTask(s.id) }
                            }
                        }
                    }
                }
            }
        } else {
            val r = detail?.role
            val decisions = detail?.autoDecisions.orEmpty()
            val cands = detail?.candidates.orEmpty() + detail?.projectCandidates.orEmpty()
            LazyColumn(
                Modifier.fillMaxSize().hazeContent(),
                contentPadding = PaddingValues(top = padding.calculateTopPadding() + 8.dp, bottom = padding.calculateBottomPadding() + 16.dp),
            ) {
                if (r != null && (r.description.isNotBlank() || !r.instructions.isNullOrBlank())) {
                    item(key = "mem-role") {
                        SectionHeader(tr("角色职责与原则", "Role charter & principles"))
                        Surface(
                            shape = RoundedCornerShape(12.dp),
                            color = ownwardColors.Surface1,
                            modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 4.dp),
                        ) {
                            Column(Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                                if (r.description.isNotBlank()) Text(r.description, style = MaterialTheme.typography.bodyMedium)
                                if (!r.instructions.isNullOrBlank()) MarkdownText(r.instructions)
                            }
                        }
                    }
                }
                if (decisions.isNotEmpty()) {
                    item(key = "mem-dec-hdr") { SectionHeader(tr("沉淀决策 (${decisions.size})", "Decisions (${decisions.size})")) }
                    items(decisions, key = { "dec-" + it.id }) { d ->
                        Surface(
                            shape = RoundedCornerShape(10.dp),
                            color = ownwardColors.Surface1,
                            modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 3.dp),
                        ) {
                            Column(Modifier.padding(12.dp)) {
                                Text(d.text, style = MaterialTheme.typography.bodySmall)
                                if (d.addedAt.isNotEmpty()) {
                                    Text(d.addedAt, style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.padding(top = 4.dp))
                                }
                            }
                        }
                    }
                }
                if (cands.isNotEmpty()) {
                    item(key = "mem-cand-hdr") { SectionHeader(tr("候选经验 (${cands.size})", "Candidate insights (${cands.size})")) }
                    items(cands, key = { "cand-" + it.id + it.text.hashCode() }) { c ->
                        Surface(
                            shape = RoundedCornerShape(10.dp),
                            color = ownwardColors.Surface1,
                            modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 3.dp),
                        ) {
                            Column(Modifier.padding(12.dp)) {
                                Text(c.text, style = MaterialTheme.typography.bodySmall)
                                if (c.evidence.isNotBlank()) {
                                    Text(c.evidence, style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.padding(top = 4.dp))
                                }
                            }
                        }
                    }
                }
                item(key = "mem-note") {
                    Text(
                        tr("原则与长期记忆的晋升审校在桌面端「角色」页完成。", "Promotion and editing of long-term memory is managed on the desktop Roles page."),
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                        modifier = Modifier.padding(horizontal = 16.dp, vertical = 16.dp),
                    )
                }
            }
        }
    }
}

@Composable
private fun RoleSessionRow(item: RoleSessionItem, onClick: () -> Unit) {
    val now = System.currentTimeMillis()
    val running = item.status == "running"
    val dotColor = if (running) ownwardColors.Success else MaterialTheme.colorScheme.onSurfaceVariant.copy(alpha = 0.5f)
    val title = item.askTitle?.takeIf { it.isNotBlank() } ?: item.title.ifEmpty { item.id }
    Surface(
        shape = RoundedCornerShape(12.dp),
        color = ownwardColors.Surface1,
        modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 4.dp).clickable(onClick = onClick),
    ) {
        Column(Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Box(Modifier.size(8.dp).background(dotColor, CircleShape))
                Spacer(Modifier.width(8.dp))
                Text(title, style = MaterialTheme.typography.bodyMedium, fontWeight = FontWeight.Medium, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f))
                if (item.automated) {
                    Text(
                        tr("自动", "Auto"),
                        style = MaterialTheme.typography.labelSmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                        modifier = Modifier.padding(horizontal = 6.dp),
                    )
                }
                Text(ageText(item.lastAt, now), style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
            if (item.last.isNotBlank()) {
                Text(item.last, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 2, overflow = TextOverflow.Ellipsis, modifier = Modifier.padding(start = 16.dp))
            }
        }
    }
}
