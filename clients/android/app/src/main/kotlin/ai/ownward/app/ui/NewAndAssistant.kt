package ai.ownward.app.ui

import ai.ownward.app.R
import ai.ownward.app.data.ActiveEngineSpec
import ai.ownward.app.data.AgentRole
import ai.ownward.app.data.ApiException
import ai.ownward.app.data.AskUserPick
import ai.ownward.app.data.AssistantActivity
import ai.ownward.app.data.AssistantMsg
import ai.ownward.app.data.AssistantResult
import ai.ownward.app.data.AssistantState
import ai.ownward.app.data.AssistantUpload
import ai.ownward.app.data.ImageEncoder
import ai.ownward.app.data.OutImage
import ai.ownward.app.data.OwnwardClient
import ai.ownward.app.data.ReadUploadResult
import ai.ownward.app.data.UploadLimits
import ai.ownward.app.data.UploadReader
import ai.ownward.app.data.WorkItem
import ai.ownward.app.ui.theme.ownwardColors
import android.net.Uri
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.PickVisualMediaRequest
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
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
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.automirrored.filled.KeyboardArrowRight
import androidx.compose.material.icons.filled.Add
import androidx.compose.material.icons.filled.ArrowUpward
import androidx.compose.material.icons.filled.Check
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.KeyboardArrowDown
import androidx.compose.material.icons.outlined.AttachFile
import androidx.compose.material.icons.outlined.Image
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CenterAlignedTopAppBar
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.FilterChip
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Scaffold
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBarDefaults
import androidx.compose.material3.rememberModalBottomSheetState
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
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch

/* ---------------- 头像 ---------------- */
/** 角色色头像：淡底 + 色字；主助手是唯一实色头像（WorkList 同款） */
@Composable
fun RoleAvatar(text: String, colorHex: String, solid: Boolean = false, size: Int = 36) {
    val c = hexColor(colorHex)
    Box(Modifier.size(size.dp).background(if (solid) c else c.copy(alpha = 0.16f), CircleShape), contentAlignment = Alignment.Center) {
        Text(text, color = if (solid) Color.White else c, style = MaterialTheme.typography.labelLarge, fontWeight = FontWeight.Bold)
    }
}

private fun firstChar(name: String): String = name.trim().let { if (it.isEmpty()) "?" else String(Character.toChars(it.codePointAt(0))).uppercase() }

/** 主助手头像固定色（web 的 assistant 实色头像用的是主色） */
const val ASSISTANT_COLOR = "#5B74C9"

/* ---------------- ＋ 新建 ---------------- */
/**
 * ＋ 新建（工作页右上 ＋ / 侧边栏「派任务」进同一个 sheet）：像 IM 选联系人——搜索 + 分组。
 * 角色来自 GET /api/roles，最近派过活的排前面（看板上的 lastAt）。
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun NewPickerSheet(client: OwnwardClient, onPick: (Contact) -> Unit, onDismiss: () -> Unit) {
    var roles by remember { mutableStateOf<List<AgentRole>?>(null) }
    var recentItems by remember { mutableStateOf<List<WorkItem>>(emptyList()) }
    var error by remember { mutableStateOf<String?>(null) }
    var q by rememberSaveable { mutableStateOf("") }
    LaunchedEffect(Unit) {
        runCatching { client.roles() }.onSuccess { roles = it.roles }.onFailure { if (it !is CancellationException) error = it.message }
        runCatching { client.workItems() }.onSuccess { recentItems = it.items }
    }
    val groups = remember(roles, recentItems, q) { contactGroups(roles, recentFromWork(recentItems), q) }
    ModalBottomSheet(onDismissRequest = onDismiss, sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true)) {
        Column(Modifier.fillMaxWidth().navigationBarsPadding()) {
            Text(tr("新建", "New"), style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.Bold, modifier = Modifier.padding(horizontal = 16.dp, vertical = 4.dp))
            OutlinedTextField(
                value = q, onValueChange = { q = it }, singleLine = true,
                placeholder = { Text(tr("搜索角色、项目", "Search roles, projects")) },
                modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 6.dp),
            )
            error?.let { Text(tr("角色读不到：$it", "Couldn't load roles: $it"), style = MaterialTheme.typography.bodySmall, color = ownwardColors.Danger, modifier = Modifier.padding(horizontal = 16.dp)) }
            LazyColumn(Modifier.fillMaxWidth().heightIn(max = 560.dp), contentPadding = PaddingValues(bottom = 24.dp)) {
                groups.forEach { g ->
                    item(key = "g-" + g.key) { SectionHeader(g.label) }
                    items(g.items.size, key = { "c-" + g.items[it].key }) { i ->
                        val c = g.items[i]
                        Row(
                            Modifier.fillMaxWidth().clickable { onPick(c) }.padding(horizontal = 16.dp, vertical = 8.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            when {
                                c.key == "assistant" -> Image(
                                    painter = painterResource(R.drawable.achai_avatar),
                                    contentDescription = null,
                                    contentScale = ContentScale.Crop,
                                    modifier = Modifier.size(36.dp).clip(RoundedCornerShape(10.dp)),
                                )
                                c.role != null -> RoleAvatar(firstChar(c.name), roleColor(c.role.name, c.role.primaryProject))
                                else -> RoleAvatar(tr("派", "D"), "#7A6FBF")
                            }
                            Spacer(Modifier.width(12.dp))
                            Column(Modifier.weight(1f)) {
                                Text(c.name, style = MaterialTheme.typography.bodyMedium, fontWeight = FontWeight.SemiBold)
                                if (c.sub.isNotEmpty()) Text(c.sub, style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 1, overflow = TextOverflow.Ellipsis)
                            }
                        }
                    }
                }
                if (roles == null && error == null) item { Text(tr("正在读角色…", "Loading roles…"), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.padding(16.dp)) }
            }
        }
    }
}

/* ---------------- 草稿态的一件事页 ---------------- */
/**
 * 选了主助手 / 角色之后：只有头部 + 输入框，写明发给谁。
 * 主助手 → POST /api/assistant/send {text}；角色 → POST /api/assistant/dispatch-role {roleId, text}。
 * 成功后回工作列表并选中新卡（onSent 带新卡 id；取不到给 null，列表等 SSE `work` 带出来）。
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun DraftScreen(client: OwnwardClient, target: String, name: String, sub: String, onBack: () -> Unit, onSent: (String?) -> Unit) {
    var input by rememberSaveable { mutableStateOf("") }
    var sending by remember { mutableStateOf(false) }
    val snackbar = remember { SnackbarHostState() }
    val scope = rememberCoroutineScope()
    val roleId = target.removePrefix("role:")
    val isAssistant = target == "assistant"
    fun send() {
        val text = input.trim()
        if (text.isEmpty() || sending) return
        sending = true
        scope.launch {
            try {
                val r: AssistantResult = if (isAssistant) client.assistantSend(text, "m-" + java.util.UUID.randomUUID()) else client.assistantDispatchRole(roleId, text)
                if (!r.ok) snackbar.showSnackbar(r.msg.ifBlank { tr("没发出去", "Not sent") })
                else { input = ""; onSent(newCardId(target, r)) }
            } catch (e: Exception) {
                if (e is CancellationException) throw e
                snackbar.showSnackbar(e.message ?: tr("没发出去", "Not sent"))
            } finally { sending = false }
        }
    }
    Scaffold(
        containerColor = MaterialTheme.colorScheme.background,
        snackbarHost = { SnackbarHost(snackbar) },
        topBar = {
            CenterAlignedTopAppBar(
                title = { Text(tr("新的一件事", "New item"), style = MaterialTheme.typography.titleSmall) },
                navigationIcon = { IconButton(onClick = onBack) { Icon(Icons.AutoMirrored.Filled.ArrowBack, tr("返回", "Back")) } },
                colors = TopAppBarDefaults.centerAlignedTopAppBarColors(containerColor = Color.Transparent),
                modifier = Modifier.glassBar(),
            )
        },
        bottomBar = {
            OwnwardComposer(
                input = input, onInput = { input = it }, pendingImages = emptyList(), onRemoveImage = {}, onPickImages = null,
                canSend = !sending, busy = sending,
                placeholder = if (isAssistant) tr("跟 Ownward 说要办的事", "Tell Ownward what needs doing") else tr("交给 $name 的事", "Something for $name"),
                onSend = ::send,
            )
        },
    ) { padding ->
        Column(Modifier.fillMaxSize().padding(padding).padding(24.dp), horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(8.dp)) {
            Spacer(Modifier.size(24.dp))
            if (isAssistant) {
                Image(
                    painter = painterResource(R.drawable.achai_avatar),
                    contentDescription = null,
                    contentScale = ContentScale.Crop,
                    modifier = Modifier.size(56.dp).clip(RoundedCornerShape(14.dp)),
                )
            } else {
                RoleAvatar(firstChar(name), roleColor(name, sub.substringBefore(" · ")), size = 56)
            }
            Text(if (isAssistant) "Ownward" else name, style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.Bold)
            Text(
                if (isAssistant) tr("主助手 · 你说事，它派给合适的角色；拿不准找谁才问你", "Assistant · you say it, it hands it to the right role and only asks when unsure who") else tr("发给 $name · 直接派一个新任务", "To $name · dispatches a new task directly") + (if (sub.isNotEmpty()) "\n$sub" else ""),
                style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant,
                textAlign = androidx.compose.ui.text.style.TextAlign.Center,
            )
        }
    }
}

private data class AssistantDraftAttachments(
    val images: List<Pair<Uri, OutImage>> = emptyList(),
    val uploadScope: String? = null,
    val uploads: List<AssistantUpload> = emptyList(),
    val uploadingCount: Int = 0,
) {
    val hasAny: Boolean get() = images.isNotEmpty() || uploads.isNotEmpty()
    val totalUploadBytes: Long get() = uploads.sumOf { it.bytes }
}

private const val PICK_TARGET_NEW = "__new__"

/* ---------------- 主助手页（方案 B 掌柜案头 · 移动端卡片流） ---------------- */
/**
 * 方案 B（与 web/src/assistant/AssistantView.tsx、ios AssistantView.swift 同口径）：
 * - 取消底部常驻聊天输入框，页顶置「掌柜迎宾头牌」（阿柴徽章 + 状态台可点筛选 + ＋ 新开事卡按钮）；
 * - 按钮触发首格内联开卡框；下方按「待拍板 > 异常 > 进行中 > 未读新结论」置顶与最近活跃倒序排列事卡；
 * - 已收口委托默认折叠进「已收口委托（N）」；点卡片展开详情，点「接着说」在卡内原地展开回复框。
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun AssistantScreen(
    client: OwnwardClient,
    focusKey: String?,
    onBack: (() -> Unit)? = null,
    onOpenTask: (String) -> Unit,
    onSelfDispatch: () -> Unit,
    onNewTask: (() -> Unit)? = null,
) {
    var st by remember { mutableStateOf<AssistantState?>(null) }
    var work by remember { mutableStateOf<List<WorkItem>>(emptyList()) }
    var topics by remember { mutableStateOf<List<ai.ownward.app.data.TopicView>>(emptyList()) }
    var assistantName by remember { mutableStateOf("Ownward") }
    var newEngine by rememberSaveable { mutableStateOf<ActiveEngineSpec?>(null) }
    var replyEngines by rememberSaveable { mutableStateOf(mapOf<String, ActiveEngineSpec>()) }
    var error by remember { mutableStateOf<String?>(null) }
    var filter by rememberSaveable { mutableStateOf("all") }
    var showNewCard by rememberSaveable { mutableStateOf(false) }
    var showSettled by rememberSaveable { mutableStateOf(false) }
    var newInput by rememberSaveable { mutableStateOf("") }
    var continuingKey by rememberSaveable { mutableStateOf<String?>(null) }
    var replyInput by rememberSaveable { mutableStateOf("") }
    var newAttachments by remember { mutableStateOf(AssistantDraftAttachments()) }
    var replyAttachments by remember { mutableStateOf<Map<String, AssistantDraftAttachments>>(emptyMap()) }
    var pickTarget by remember { mutableStateOf<String?>(null) }
    var expandedKeys by remember { mutableStateOf<Map<String, Boolean>>(emptyMap()) }
    var sending by remember { mutableStateOf(false) }
    val context = LocalContext.current
    val snackbar = remember { SnackbarHostState() }
    val scope = rememberCoroutineScope()
    val listState = rememberLazyListState()

    fun draftOf(target: String): AssistantDraftAttachments =
        if (target == PICK_TARGET_NEW) newAttachments else (replyAttachments[target] ?: AssistantDraftAttachments())

    fun updateDraft(target: String, transform: (AssistantDraftAttachments) -> AssistantDraftAttachments) {
        if (target == PICK_TARGET_NEW) {
            newAttachments = transform(newAttachments)
        } else {
            val next = transform(replyAttachments[target] ?: AssistantDraftAttachments())
            replyAttachments = if (!next.hasAny && next.uploadingCount == 0 && next.uploadScope == null) {
                replyAttachments - target
            } else {
                replyAttachments + (target to next)
            }
        }
    }

    val photoPicker = rememberLauncherForActivityResult(
        ActivityResultContracts.PickMultipleVisualMedia(ImageEncoder.MAX_IMAGES),
    ) { uris ->
        val target = pickTarget ?: return@rememberLauncherForActivityResult
        pickTarget = null
        if (uris.isEmpty()) return@rememberLauncherForActivityResult
        scope.launch {
            val curCount = draftOf(target).images.size
            val room = (ImageEncoder.MAX_IMAGES - curCount).coerceAtLeast(0)
            if (room == 0) {
                snackbar.showSnackbar(tr("一条消息最多 ${ImageEncoder.MAX_IMAGES} 张图", "Up to ${ImageEncoder.MAX_IMAGES} images per message"))
                return@launch
            }
            val chosen = uris.take(room)
            var failed = 0
            val encoded = chosen.mapNotNull { uri ->
                val img = ImageEncoder.fromUri(context, uri)
                if (img == null) { failed++; null } else uri to img
            }
            if (encoded.isNotEmpty()) {
                updateDraft(target) { it.copy(images = (it.images + encoded).take(ImageEncoder.MAX_IMAGES)) }
            }
            if (uris.size > room) {
                snackbar.showSnackbar(tr("最多附带 ${ImageEncoder.MAX_IMAGES} 张图，已取前 $room 张", "Up to ${ImageEncoder.MAX_IMAGES} images; kept the first $room"))
            } else if (failed > 0) {
                snackbar.showSnackbar(tr("有 $failed 张图片读取或压缩失败（单张上限 5MB）", "$failed image(s) couldn't be encoded (5MB max each)"))
            }
        }
    }

    val filePicker = rememberLauncherForActivityResult(
        ActivityResultContracts.OpenMultipleDocuments(),
    ) { uris ->
        val target = pickTarget ?: return@rememberLauncherForActivityResult
        pickTarget = null
        if (uris.isEmpty()) return@rememberLauncherForActivityResult
        scope.launch {
            val existing = draftOf(target)
            val uploadScope = existing.uploadScope ?: UploadLimits.newDraftScope()
            updateDraft(target) { it.copy(uploadScope = uploadScope, uploadingCount = it.uploadingCount + uris.size) }
            try {
                for (uri in uris) {
                    try {
                        val cur = draftOf(target)
                        when (val read = UploadReader.fromUri(context, uri, cur.uploads.size, cur.totalUploadBytes)) {
                            is ReadUploadResult.Error -> snackbar.showSnackbar(read.message)
                            is ReadUploadResult.Ok -> {
                                val res = client.uploadFile(uploadScope, read.name, read.bytes)
                                updateDraft(target) { stDraft ->
                                    val filtered = stDraft.uploads.filterNot { it.name == res.name }
                                    stDraft.copy(
                                        uploadScope = uploadScope,
                                        uploads = filtered + AssistantUpload(res.name, res.bytes),
                                    )
                                }
                            }
                        }
                    } catch (e: Exception) {
                        if (e is CancellationException) throw e
                        snackbar.showSnackbar(e.message ?: tr("附件上传失败", "Attachment upload failed"))
                    } finally {
                        updateDraft(target) { it.copy(uploadingCount = (it.uploadingCount - 1).coerceAtLeast(0)) }
                    }
                }
            } catch (e: CancellationException) {
                updateDraft(target) { it.copy(uploadingCount = 0) }
                throw e
            }
        }
    }

    fun launchPhotoPicker(target: String) {
        pickTarget = target
        photoPicker.launch(PickVisualMediaRequest(ActivityResultContracts.PickVisualMedia.ImageOnly))
    }

    fun launchFilePicker(target: String) {
        pickTarget = target
        filePicker.launch(arrayOf("*/*"))
    }

    fun removeDraftImage(target: String, uri: Uri) {
        updateDraft(target) { it.copy(images = it.images.filterNot { p -> p.first == uri }) }
    }

    fun removeDraftUpload(target: String, fileName: String) {
        val uploadScope = draftOf(target).uploadScope ?: return
        scope.launch {
            try {
                client.removeUpload(uploadScope, fileName)
                updateDraft(target) { it.copy(uploads = it.uploads.filterNot { f -> f.name == fileName }) }
            } catch (e: Exception) {
                if (e is CancellationException) throw e
                snackbar.showSnackbar(e.message ?: tr("移除失败", "Failed to remove"))
            }
        }
    }

    suspend fun refresh() {
        try { st = client.assistant(); error = null } catch (e: Exception) { if (e is CancellationException) throw e; error = e.message }
        runCatching { client.workItems() }.onSuccess { work = it.items }
        runCatching { client.topics() }.onSuccess { topics = it.topics }
        runCatching { client.state() }.getOrNull()?.assistantName?.trim()?.takeIf { it.isNotEmpty() }?.let { assistantName = it }
    }
    Poller(key = "assistant") {
        refresh()
        val activeTopic = topics.any { it.status == "open" || it.status == "verifying" }
        if (st?.busy?.isNotEmpty() == true || st?.activity?.any { it.state == "running" } == true || activeTopic) 1500L else 10_000L
    }

    val lookup = remember(work) { workTaskLookup(work) }
    val threads = remember(st) { asThreads(st) }
    val unreadTaskMap = remember(work) {
        val map = LinkedHashMap<String, String>()
        for (it in work) {
            if (!canQuickMarkSeen(it)) continue
            map[it.id] = it.id
            if (it.links.sessionId.isNotEmpty()) map[it.links.sessionId] = it.id
        }
        map
    }
    val unreadKeys = remember(unreadTaskMap) { unreadTaskMap.keys }
    val counts = remember(threads, st, lookup, unreadKeys) {
        st?.let { asHeroCounts(threads, it, lookup, unreadKeys) } ?: AsHeroCounts(0, 0, 0, 0)
    }
    val shown = remember(threads, st, filter, lookup, unreadKeys) {
        st?.let { asBentoFiltered(threads, it, filter, lookup, unreadKeys) }.orEmpty()
    }
    val bento = remember(shown, st, lookup, unreadKeys) {
        st?.let { splitBentoThreads(shown, it, lookup, unreadKeys) } ?: AsBentoGroups(emptyList(), emptyList())
    }
    val consults = remember(st) { activityByThread(st) }
    val asking = remember(st) { runningRoles(st) }
    val threadDispatchedIds = remember(threads) {
        threads.associate { g -> g.key to g.items.mapNotNull { it.dispatch?.taskId?.takeIf(String::isNotEmpty) }.toSet() }
    }
    val matchedTopicIds = remember(threads, topics, threadDispatchedIds) {
        threads.flatMap { g ->
            val ids = threadDispatchedIds[g.key].orEmpty()
            topics.filter { it.masterTaskId in ids }.map { it.id }
        }.toSet()
    }
    val orphanTopics = remember(topics, matchedTopicIds) {
        topics.filter { it.status != "done" && it.id !in matchedTopicIds }
    }
    val focusInSettled = !focusKey.isNullOrEmpty() && bento.settled.any { it.key == focusKey }
    val continuingInSettled = !continuingKey.isNullOrEmpty() && bento.settled.any { it.key == continuingKey }
    val settledVisible = filter != "all" || showSettled || focusInSettled || continuingInSettled
    val showNewEditor = showNewCard || (st != null && threads.isEmpty())

    fun isCardExpanded(g: AsThread): Boolean {
        if (g.key == focusKey || g.key == continuingKey) return true
        expandedKeys[g.key]?.let { return it }
        if (consults.byThread[g.key].orEmpty().any { it.state == "running" }) return true
        val s = st ?: return false
        val k = asThreadState(g, s, lookup).key
        return k == "ask" || k == "bad"
    }

    fun unreadBoardIds(g: AsThread): List<String> =
        threadTaskIds(g).mapNotNull { unreadTaskMap[it] }.distinct()

    var focused by remember { mutableStateOf(false) }
    LaunchedEffect(bento.active.size, bento.settled.size, focusKey) {
        if (focused || focusKey.isNullOrEmpty()) return@LaunchedEffect
        val ai = bento.active.indexOfFirst { it.key == focusKey }
        if (ai >= 0) {
            listState.scrollToItem(ai + 1)
            focused = true
        } else {
            val si = bento.settled.indexOfFirst { it.key == focusKey }
            if (si >= 0) {
                showSettled = true
                listState.scrollToItem(bento.active.size + si + 2)
                focused = true
            }
        }
    }

    fun post(block: suspend () -> AssistantResult, okMsg: String) {
        scope.launch {
            val r = try { block() } catch (e: ApiException) { AssistantResult(false, e.message ?: "") } catch (e: Exception) { if (e is CancellationException) throw e; AssistantResult(false, e.message ?: "") }
            snackbar.showSnackbar(if (r.ok) r.msg.ifBlank { okMsg } else r.msg.ifBlank { tr("没发出去", "Not sent") })
            refresh()
        }
    }

    fun markSeenSilent(ids: List<String>) {
        if (ids.isEmpty()) return
        scope.launch {
            runCatching { client.workItemsSeen(ids) }
            refresh()
        }
    }

    fun archiveThread(g: AsThread, archived: Boolean) {
        if (archived) {
            expandedKeys = expandedKeys + (g.key to false)
            if (continuingKey == g.key) continuingKey = null
        }
        val ids = if (archived) unreadBoardIds(g) else emptyList()
        scope.launch {
            if (ids.isNotEmpty()) runCatching { client.workItemsSeen(ids) }
            val r = try { client.assistantArchive(g.key, archived) }
                catch (e: ApiException) { AssistantResult(false, e.message ?: "") }
                catch (e: Exception) { if (e is CancellationException) throw e; AssistantResult(false, e.message ?: "") }
            if (!r.ok) snackbar.showSnackbar(r.msg.ifBlank { tr("操作失败", "Action failed") })
            refresh()
        }
    }

    val answer: suspend (String, String, List<AskUserPick>) -> Boolean = { askId, text, picks ->
        val r = try { client.assistantAnswer(text, askId, picks, AskMutationIds.take(askId)) }
            catch (e: Exception) { if (e is CancellationException) throw e; AssistantResult(false, e.message ?: "") }
        if (r.ok) { AskMutationIds.done(askId); filter = "all" }
        val note = if (r.ok) (if (r.msg == ASK_ALREADY_ANSWERED) tr("这张卡已经答过了", "This card was already answered") else tr("已提交", "Submitted"))
            else r.msg.ifBlank { tr("没发出去", "Not sent") }
        scope.launch { snackbar.showSnackbar(note) }
        refresh()
        r.ok
    }

    fun sendNewCard() {
        val text = newInput.trim()
        val att = newAttachments
        if (text.isEmpty() || sending || att.uploadingCount > 0) return
        sending = true
        scope.launch {
            try {
                val r = client.assistantSend(
                    text = text,
                    clientMutationId = "m-" + java.util.UUID.randomUUID(),
                    engine = newEngine,
                    images = att.images.map { it.second },
                    uploadScope = att.uploadScope?.takeIf { att.uploads.isNotEmpty() },
                )
                if (r.ok) {
                    newEngine = null
                    newInput = ""
                    newAttachments = AssistantDraftAttachments()
                    showNewCard = false
                    filter = "all"
                } else snackbar.showSnackbar(r.msg.ifBlank { tr("没发出去", "Not sent") })
            } catch (e: Exception) {
                if (e is CancellationException) throw e
                snackbar.showSnackbar(e.message ?: tr("没发出去", "Not sent"))
            } finally { sending = false }
            refresh()
        }
    }

    @Composable
    fun ReplyEnginePicker(threadKey: String) {
        DraftEnginePicker(client, replyEngines[threadKey]) { selected ->
            replyEngines = if (selected == null) replyEngines - threadKey else replyEngines + (threadKey to selected)
        }
    }

    fun sendReply(threadKey: String) {
        val text = replyInput.trim()
        val att = replyAttachments[threadKey] ?: AssistantDraftAttachments()
        if ((text.isEmpty() && !att.hasAny) || sending || att.uploadingCount > 0) return
        sending = true
        scope.launch {
            try {
                val r = client.assistantSend(
                    text = text,
                    clientMutationId = "m-" + java.util.UUID.randomUUID(),
                    threadId = threadKey,
                    engine = replyEngines[threadKey],
                    images = att.images.map { it.second },
                    uploadScope = att.uploadScope?.takeIf { att.uploads.isNotEmpty() },
                )
                if (r.ok) {
                    replyEngines = replyEngines - threadKey
                    replyAttachments = replyAttachments - threadKey
                    replyInput = ""
                    continuingKey = null
                    expandedKeys = expandedKeys + (threadKey to true)
                    filter = "all"
                } else snackbar.showSnackbar(r.msg.ifBlank { tr("没发出去", "Not sent") })
            } catch (e: Exception) {
                if (e is CancellationException) throw e
                snackbar.showSnackbar(e.message ?: tr("没发出去", "Not sent"))
            } finally { sending = false }
            refresh()
        }
    }

    Scaffold(
        containerColor = MaterialTheme.colorScheme.background,
        snackbarHost = { SnackbarHost(snackbar) },
        topBar = {
            Column(Modifier.glassBar()) {
                CenterAlignedTopAppBar(
                    title = {
                        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                            Text(assistantName, style = MaterialTheme.typography.titleSmall, maxLines = 1, overflow = TextOverflow.Ellipsis)
                            if (st?.mode == "simple") SimpleModeChip()
                        }
                    },
                    navigationIcon = { if (onBack != null) IconButton(onClick = onBack) { Icon(Icons.AutoMirrored.Filled.ArrowBack, tr("返回", "Back")) } },
                    actions = {
                        if (onNewTask != null) {
                            RoundIconButton(Icons.Filled.Add, tr("新建", "New")) { onNewTask() }
                            Spacer(Modifier.width(4.dp))
                        }
                    },
                    colors = TopAppBarDefaults.centerAlignedTopAppBarColors(containerColor = Color.Transparent),
                )
                ErrorBanner(if (st != null && error != null) tr("刷新失败，下面是上一次拿到的内容：$error", "Refresh failed; showing the last loaded content: $error") else null)
            }
        },
    ) { padding ->
        val bottomInset = padding.calculateBottomPadding() + (if (onBack == null) LocalBottomBarPadding.current else 0.dp) + 16.dp
        LazyColumn(
            Modifier.fillMaxSize().hazeContent(),
            state = listState,
            contentPadding = PaddingValues(top = padding.calculateTopPadding() + 10.dp, bottom = bottomInset),
        ) {
            item(key = "hero") {
                ShopkeeperHeroCard(
                    name = assistantName,
                    counts = counts,
                    hasThreads = threads.isNotEmpty(),
                    filter = filter,
                    onFilter = { next -> filter = if (filter == next) "all" else next },
                    onClearFilter = { filter = "all" },
                    onNewCard = {
                        continuingKey = null
                        showNewCard = true
                    },
                )
            }

            if (showNewEditor) {
                item(key = "new-card-composer") {
                    InlineNewCardComposer(
                        assistantName = assistantName,
                        input = newInput,
                        onInput = { newInput = it },
                        attachments = newAttachments,
                        onPickImages = { launchPhotoPicker(PICK_TARGET_NEW) },
                        onPickFiles = { launchFilePicker(PICK_TARGET_NEW) },
                        onRemoveImage = { removeDraftImage(PICK_TARGET_NEW, it) },
                        onRemoveUpload = { removeDraftUpload(PICK_TARGET_NEW, it) },
                        busy = sending,
                        canCollapse = threads.isNotEmpty(),
                        onClose = { showNewCard = false },
                        enginePicker = { DraftEnginePicker(client, newEngine) { newEngine = it } },
                        onSend = ::sendNewCard,
                    )
                }
            }

            if (asking.isNotEmpty()) {
                item(key = "asking") {
                    Surface(
                        shape = RoundedCornerShape(12.dp),
                        color = ownwardColors.Surface1,
                        modifier = Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 4.dp)
                            .semantics { liveRegion = LiveRegionMode.Polite },
                    ) {
                        Row(Modifier.padding(horizontal = 12.dp, vertical = 8.dp), verticalAlignment = Alignment.CenterVertically) {
                            ThinkingDots()
                            Spacer(Modifier.width(8.dp))
                            Text(
                                tr("正在问 ${joinNames(asking)}…", "Asking ${joinNames(asking)}…"),
                                style = MaterialTheme.typography.labelMedium,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                            )
                        }
                    }
                }
            }

            if (st == null || threads.isEmpty() || shown.isEmpty()) {
                item(key = "hint") {
                    when {
                        st == null -> Hint(error?.let { tr("主助手暂时无法载入：$it", "The assistant couldn't load: $it") } ?: tr("正在载入…", "Loading…"))
                        threads.isEmpty() -> Hint(tr("说一句要办的事，比如「派发弹窗的最近目录排序不对，改一下」。它会交给对应的角色，派出去的任务在这里能看到进展。", "Say what needs doing, e.g. “The recent-folder order in the dispatch dialog is wrong, fix it.” It hands it to the right role, and you can follow the dispatched tasks here."))
                        shown.isEmpty() -> Hint(tr("这一类现在没有", "Nothing in this category right now"))
                    }
                }
            }

            if (st?.busy?.isNotEmpty() == true) {
                item(key = "busy") {
                    Row(Modifier.padding(horizontal = 16.dp, vertical = 8.dp), verticalAlignment = Alignment.CenterVertically) {
                        ThinkingDots()
                        Text(tr("正在安排 · 看看交给谁", "Arranging · deciding who takes it"), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.padding(start = 10.dp))
                    }
                }
            }

            val s = st
            if (s != null) {
                items(bento.active.size, key = { "a-" + bento.active[it].key }) { i ->
                    val g = bento.active[i]
                    val ids = threadDispatchedIds[g.key].orEmpty()
                    val blockTopics = topics.filter { it.masterTaskId in ids }
                    AsCardShell(
                        client = client,
                        g = g, st = s, lookup = lookup, work = work,
                        expanded = isCardExpanded(g),
                        focus = g.key == focusKey || g.key == continuingKey,
                        continuing = g.key == continuingKey,
                        unreadIds = unreadBoardIds(g),
                        consults = consults.byThread[g.key].orEmpty(),
                        topics = blockTopics,
                        replyInput = replyInput,
                        onReplyInput = { replyInput = it },
                        replyAttachments = replyAttachments[g.key] ?: AssistantDraftAttachments(),
                        onPickReplyImages = { launchPhotoPicker(g.key) },
                        onPickReplyFiles = { launchFilePicker(g.key) },
                        onRemoveReplyImage = { removeDraftImage(g.key, it) },
                        onRemoveReplyUpload = { removeDraftUpload(g.key, it) },
                        sending = sending,
                        onToggleExpand = { pinOpen ->
                            val next = if (pinOpen) true else !isCardExpanded(g)
                            if (next) markSeenSilent(unreadBoardIds(g))
                            expandedKeys = expandedKeys + (g.key to next)
                            if (!next && continuingKey == g.key) continuingKey = null
                        },
                        onStartContinue = {
                            markSeenSilent(unreadBoardIds(g))
                            showNewCard = false
                            expandedKeys = expandedKeys + (g.key to true)
                            continuingKey = g.key
                        },
                        onCancelContinue = { continuingKey = null },
                        enginePicker = { ReplyEnginePicker(g.key) },
                        onSendReply = { sendReply(g.key) },
                        onArchive = { archiveThread(g, it) },
                        onAnswer = { askId, text, picks ->
                            expandedKeys = expandedKeys + (g.key to true)
                            answer(askId, text, picks)
                        },
                        onOpenTask = { id ->
                            markSeenSilent(unreadBoardIds(g))
                            onOpenTask(id)
                        },
                        onChoose = { askId, roleId ->
                            expandedKeys = expandedKeys + (g.key to true)
                            post({ client.assistantChoose(askId, roleId) }, tr("已派出", "Dispatched"))
                        },
                        onResend = { m -> post({ client.assistantSend(m.text, "m-" + java.util.UUID.randomUUID(), resendOf = m.id) }, tr("已重发", "Resent")) },
                        onSelfDispatch = onSelfDispatch,
                    )
                }

                if (bento.active.isEmpty() && bento.settled.isNotEmpty() && filter == "all") {
                    item(key = "desk-empty") {
                        Hint(tr("案头已清空，需要时点「新开事卡」或展开下方已收口记录", "Desk cleared — tap New card or expand settled items below"))
                    }
                }

                if (bento.settled.isNotEmpty() && filter == "all") {
                    item(key = "settled-toggle") {
                        Row(
                            Modifier
                                .fillMaxWidth()
                                .clickable { showSettled = !showSettled }
                                .padding(horizontal = 16.dp, vertical = 10.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(6.dp),
                        ) {
                            Icon(
                                if (settledVisible) Icons.Filled.KeyboardArrowDown else Icons.AutoMirrored.Filled.KeyboardArrowRight,
                                contentDescription = null,
                                tint = MaterialTheme.colorScheme.onSurfaceVariant,
                                modifier = Modifier.size(16.dp),
                            )
                            Text(
                                tr("已收口委托（${bento.settled.size}）", "Settled (${bento.settled.size})"),
                                style = MaterialTheme.typography.labelMedium,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                            )
                            Box(Modifier.weight(1f).height(1.dp).background(ownwardColors.OutlineFaint))
                        }
                    }
                }

                if (settledVisible) {
                    items(bento.settled.size, key = { "s-" + bento.settled[it].key }) { i ->
                        val g = bento.settled[i]
                        val ids = threadDispatchedIds[g.key].orEmpty()
                        val blockTopics = topics.filter { it.masterTaskId in ids }
                        AsCardShell(
                            client = client,
                            g = g, st = s, lookup = lookup, work = work,
                            expanded = isCardExpanded(g),
                            focus = g.key == focusKey || g.key == continuingKey,
                            continuing = g.key == continuingKey,
                            unreadIds = unreadBoardIds(g),
                            consults = consults.byThread[g.key].orEmpty(),
                            topics = blockTopics,
                            replyInput = replyInput,
                            onReplyInput = { replyInput = it },
                            replyAttachments = replyAttachments[g.key] ?: AssistantDraftAttachments(),
                            onPickReplyImages = { launchPhotoPicker(g.key) },
                            onPickReplyFiles = { launchFilePicker(g.key) },
                            onRemoveReplyImage = { removeDraftImage(g.key, it) },
                            onRemoveReplyUpload = { removeDraftUpload(g.key, it) },
                            sending = sending,
                            onToggleExpand = { pinOpen ->
                                val next = if (pinOpen) true else !isCardExpanded(g)
                                expandedKeys = expandedKeys + (g.key to next)
                                if (!next && continuingKey == g.key) continuingKey = null
                            },
                            onStartContinue = {
                                showNewCard = false
                                expandedKeys = expandedKeys + (g.key to true)
                                continuingKey = g.key
                            },
                            onCancelContinue = { continuingKey = null },
                            enginePicker = { ReplyEnginePicker(g.key) },
                            onSendReply = { sendReply(g.key) },
                            onArchive = { archiveThread(g, it) },
                            onAnswer = { askId, text, picks ->
                                expandedKeys = expandedKeys + (g.key to true)
                                answer(askId, text, picks)
                            },
                            onOpenTask = onOpenTask,
                            onChoose = { askId, roleId ->
                                expandedKeys = expandedKeys + (g.key to true)
                                post({ client.assistantChoose(askId, roleId) }, tr("已派出", "Dispatched"))
                            },
                            onResend = { m -> post({ client.assistantSend(m.text, "m-" + java.util.UUID.randomUUID(), resendOf = m.id) }, tr("已重发", "Resent")) },
                            onSelfDispatch = onSelfDispatch,
                        )
                    }
                }
            }

            if (st != null && consults.other.isNotEmpty()) {
                item(key = "consult-other") {
                    Box(Modifier.padding(horizontal = 12.dp, vertical = 6.dp)) { ConsultCard(consults.other, other = true) }
                }
            }
            if (st != null && orphanTopics.isNotEmpty()) {
                items(orphanTopics.size, key = { "tp-" + orphanTopics[it].id }) { idx ->
                    Box(Modifier.padding(horizontal = 12.dp, vertical = 6.dp)) {
                        TopicCard(orphanTopics[idx], work, onOpenTask)
                    }
                }
            }
        }
    }


}

/** 方案 B 掌柜迎宾头牌（Android）：阿柴徽章 + 今日状态台筛选 + 主按钮「＋ 新开事卡」 */
@Composable
private fun ShopkeeperHeroCard(
    name: String,
    counts: AsHeroCounts,
    hasThreads: Boolean,
    filter: String,
    onFilter: (String) -> Unit,
    onClearFilter: () -> Unit,
    onNewCard: () -> Unit,
) {
    Surface(
        shape = RoundedCornerShape(16.dp),
        color = ownwardColors.Surface1,
        border = BorderStroke(1.dp, ownwardColors.OutlineFaint),
        modifier = Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 4.dp),
    ) {
        Column(Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                Box(contentAlignment = Alignment.TopEnd) {
                    Image(
                        painter = painterResource(R.drawable.achai_avatar),
                        contentDescription = null,
                        contentScale = ContentScale.Crop,
                        modifier = Modifier
                            .size(44.dp)
                            .clip(RoundedCornerShape(11.dp))
                            .border(1.dp, ownwardColors.Outline, RoundedCornerShape(11.dp)),
                    )
                    if (counts.ask > 0) {
                        Box(
                            Modifier
                                .offset(x = 5.dp, y = (-5).dp)
                                .background(ownwardColors.Warn, CircleShape)
                                .padding(horizontal = 5.dp, vertical = 1.dp),
                        ) {
                            Text("${counts.ask}", color = Color.White, style = MaterialTheme.typography.labelSmall, fontWeight = FontWeight.Bold)
                        }
                    }
                }
                Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                    Text(name, style = MaterialTheme.typography.titleSmall, fontWeight = FontWeight.SemiBold, maxLines = 1, overflow = TextOverflow.Ellipsis)
                    Text(
                        tr("掌柜案头 · 交办与拍板", "Shopkeeper desk · delegate & decide"),
                        style = MaterialTheme.typography.labelSmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                        maxLines = 1,
                    )
                }
            }

            if (hasThreads) {
                Row(
                    Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    FilterChip(
                        selected = filter == "ask",
                        enabled = counts.ask > 0 || filter == "ask",
                        onClick = { onFilter("ask") },
                        label = { Text(tr("${counts.ask} 件等你拍板", "${counts.ask} waiting"), style = MaterialTheme.typography.labelSmall) },
                    )
                    FilterChip(
                        selected = filter == "run",
                        enabled = counts.run > 0 || filter == "run",
                        onClick = { onFilter("run") },
                        label = { Text(tr("${counts.run} 件进行中", "${counts.run} running"), style = MaterialTheme.typography.labelSmall) },
                    )
                    FilterChip(
                        selected = filter == "new",
                        enabled = counts.newCount > 0 || filter == "new",
                        onClick = { onFilter("new") },
                        label = { Text(tr("${counts.newCount} 件未读新结论", "${counts.newCount} unread"), style = MaterialTheme.typography.labelSmall) },
                    )
                    if (filter != "all") {
                        TextButton(onClick = onClearFilter) {
                            Text(tr("看全部", "Show all"), style = MaterialTheme.typography.labelSmall)
                        }
                    }
                }
            }

            Button(
                onClick = onNewCard,
                shape = RoundedCornerShape(12.dp),
                colors = ButtonDefaults.buttonColors(
                    containerColor = MaterialTheme.colorScheme.onBackground,
                    contentColor = MaterialTheme.colorScheme.background,
                ),
                modifier = Modifier.fillMaxWidth(),
            ) {
                Icon(Icons.Filled.Add, contentDescription = null, modifier = Modifier.size(16.dp))
                Spacer(Modifier.width(6.dp))
                Text(tr("新开事卡", "New card"), style = MaterialTheme.typography.labelLarge)
            }
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun DraftAttachmentsStrip(
    attachments: AssistantDraftAttachments,
    onRemoveImage: (Uri) -> Unit,
    onRemoveUpload: (String) -> Unit,
) {
    if (!attachments.hasAny && attachments.uploadingCount == 0) return
    Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
        if (attachments.images.isNotEmpty()) {
            var viewing by remember { mutableStateOf<Int?>(null) }
            viewing?.let { start -> ImageViewer(attachments.images.map { it.first }, start, null) { viewing = null } }
            Row(
                Modifier.horizontalScroll(rememberScrollState()),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                attachments.images.forEachIndexed { i, (uri, _) ->
                    Box {
                        coil.compose.AsyncImage(
                            model = uri,
                            contentDescription = null,
                            contentScale = ContentScale.Crop,
                            modifier = Modifier
                                .size(56.dp)
                                .clip(RoundedCornerShape(10.dp))
                                .background(ownwardColors.Surface2)
                                .viewerThumb(i, attachments.images.size) { viewing = i },
                        )
                        IconButton(
                            onClick = { onRemoveImage(uri) },
                            modifier = Modifier
                                .size(20.dp)
                                .align(Alignment.TopEnd)
                                .background(Color.Black.copy(alpha = 0.55f), CircleShape),
                        ) {
                            Icon(Icons.Filled.Close, tr("移除图片", "Remove image"), tint = Color.White, modifier = Modifier.size(12.dp))
                        }
                    }
                }
            }
        }
        if (attachments.uploads.isNotEmpty() || attachments.uploadingCount > 0) {
            FlowRow(
                horizontalArrangement = Arrangement.spacedBy(6.dp),
                verticalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                attachments.uploads.forEach { file ->
                    Surface(
                        shape = RoundedCornerShape(10.dp),
                        color = ownwardColors.Surface2,
                        border = BorderStroke(1.dp, ownwardColors.OutlineFaint),
                    ) {
                        Row(
                            Modifier.padding(start = 8.dp, end = 4.dp, top = 4.dp, bottom = 4.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(4.dp),
                        ) {
                            Icon(Icons.Outlined.AttachFile, contentDescription = null, tint = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.size(14.dp))
                            Text(
                                file.name,
                                style = MaterialTheme.typography.labelSmall,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                                modifier = Modifier.widthIn(max = 180.dp).padding(end = 2.dp),
                            )
                            Text(
                                UploadLimits.formatBytes(file.bytes),
                                style = MaterialTheme.typography.labelSmall,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                            )
                            IconButton(onClick = { onRemoveUpload(file.name) }, modifier = Modifier.size(20.dp)) {
                                Icon(Icons.Filled.Close, tr("移除附件", "Remove attachment"), modifier = Modifier.size(12.dp))
                            }
                        }
                    }
                }
                if (attachments.uploadingCount > 0) {
                    Surface(
                        shape = RoundedCornerShape(10.dp),
                        color = ownwardColors.Surface2,
                        border = BorderStroke(1.dp, ownwardColors.OutlineFaint),
                    ) {
                        Row(
                            Modifier.padding(horizontal = 8.dp, vertical = 5.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(6.dp),
                        ) {
                            CircularProgressIndicator(Modifier.size(12.dp), strokeWidth = 1.8.dp)
                            Text(
                                tr("正在上传（${attachments.uploadingCount}）…", "Uploading (${attachments.uploadingCount})…"),
                                style = MaterialTheme.typography.labelSmall,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                            )
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun AttachmentActionButtons(
    enabled: Boolean,
    imageCount: Int,
    uploadCount: Int,
    onPickImages: () -> Unit,
    onPickFiles: () -> Unit,
) {
    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(2.dp)) {
        IconButton(
            enabled = enabled && imageCount < ImageEncoder.MAX_IMAGES,
            onClick = onPickImages,
            modifier = Modifier.size(34.dp),
        ) {
            Icon(
                Icons.Outlined.Image,
                contentDescription = tr("添加图片", "Add images"),
                tint = if (enabled && imageCount < ImageEncoder.MAX_IMAGES) MaterialTheme.colorScheme.onSurfaceVariant else ownwardColors.Outline,
                modifier = Modifier.size(18.dp),
            )
        }
        IconButton(
            enabled = enabled && uploadCount < UploadLimits.MAX_FILES,
            onClick = onPickFiles,
            modifier = Modifier.size(34.dp),
        ) {
            Icon(
                Icons.Outlined.AttachFile,
                contentDescription = tr("添加附件", "Add files"),
                tint = if (enabled && uploadCount < UploadLimits.MAX_FILES) MaterialTheme.colorScheme.onSurfaceVariant else ownwardColors.Outline,
                modifier = Modifier.size(18.dp),
            )
        }
    }
}

@Composable
private fun AssistantMessageImages(msgId: String, count: Int, client: OwnwardClient) {
    if (count <= 0) return
    val context = LocalContext.current
    val auth = client.authHeader()
    val urls = remember(msgId, count, client) {
        (0 until count).map { i -> client.absUrl(client.assistantImagePath(msgId, i)) }
    }
    var viewing by remember { mutableStateOf<Int?>(null) }
    viewing?.let { ImageViewer(urls, it, auth) { viewing = null } }
    Row(
        Modifier.horizontalScroll(rememberScrollState()).padding(top = 4.dp),
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        urls.forEachIndexed { i, url ->
            coil.compose.AsyncImage(
                model = ownwardImageRequest(context, url, auth).build(),
                contentDescription = null,
                contentScale = ContentScale.Crop,
                modifier = Modifier
                    .size(84.dp)
                    .clip(RoundedCornerShape(10.dp))
                    .background(ownwardColors.Surface2)
                    .viewerThumb(i, urls.size) { viewing = i },
            )
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun AssistantMessageUploads(uploads: List<AssistantUpload>) {
    if (uploads.isEmpty()) return
    FlowRow(
        Modifier.padding(top = 4.dp),
        horizontalArrangement = Arrangement.spacedBy(6.dp),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        uploads.forEach { file ->
            Surface(
                shape = RoundedCornerShape(8.dp),
                color = ownwardColors.Surface2,
                border = BorderStroke(1.dp, ownwardColors.OutlineFaint),
            ) {
                Row(
                    Modifier.padding(horizontal = 8.dp, vertical = 4.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(4.dp),
                ) {
                    Icon(Icons.Outlined.AttachFile, contentDescription = null, tint = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.size(13.dp))
                    Text(file.name, style = MaterialTheme.typography.labelSmall, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.widthIn(max = 180.dp))
                    Text(UploadLimits.formatBytes(file.bytes), style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                }
            }
        }
    }
}

@Composable
private fun InlineNewCardComposer(
    assistantName: String,
    input: String,
    onInput: (String) -> Unit,
    attachments: AssistantDraftAttachments,
    onPickImages: () -> Unit,
    onPickFiles: () -> Unit,
    onRemoveImage: (Uri) -> Unit,
    onRemoveUpload: (String) -> Unit,
    busy: Boolean,
    canCollapse: Boolean,
    onClose: () -> Unit,
    enginePicker: @Composable () -> Unit,
    onSend: () -> Unit,
) {
    val canSend = !busy && attachments.uploadingCount == 0 && input.trim().isNotEmpty()
    Surface(
        shape = RoundedCornerShape(16.dp),
        color = ownwardColors.Surface1,
        border = BorderStroke(1.5.dp, MaterialTheme.colorScheme.primary.copy(alpha = 0.6f)),
        modifier = Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 6.dp),
    ) {
        Column(Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Text(tr("新开一张事卡", "Start a new card"), style = MaterialTheme.typography.labelLarge, fontWeight = FontWeight.SemiBold)
                Spacer(Modifier.weight(1f))
                enginePicker()
                if (canCollapse) {
                    TextButton(onClick = onClose) { Text(tr("收起", "Close"), style = MaterialTheme.typography.labelSmall) }
                }
            }
            DraftAttachmentsStrip(attachments, onRemoveImage, onRemoveUpload)
            OutlinedTextField(
                value = input,
                onValueChange = onInput,
                placeholder = { Text(tr("跟 $assistantName 说要办的事…", "Tell $assistantName what needs doing…"), style = MaterialTheme.typography.bodySmall) },
                minLines = 2,
                maxLines = 6,
                modifier = Modifier.fillMaxWidth(),
            )
            if (input.trim().isEmpty() && attachments.hasAny) {
                Text(
                    tr("说一句要办什么，图片和附件会一起发出", "Add a brief note — images and files will be sent along"),
                    style = MaterialTheme.typography.labelSmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
            Row(verticalAlignment = Alignment.CenterVertically) {
                AttachmentActionButtons(
                    enabled = !busy,
                    imageCount = attachments.images.size,
                    uploadCount = attachments.uploads.size,
                    onPickImages = onPickImages,
                    onPickFiles = onPickFiles,
                )
                Spacer(Modifier.weight(1f))
                IconButton(
                    enabled = canSend,
                    onClick = onSend,
                    modifier = Modifier
                        .size(38.dp)
                        .background(if (canSend) MaterialTheme.colorScheme.onBackground else ownwardColors.Outline, CircleShape),
                ) {
                    if (busy) CircularProgressIndicator(Modifier.size(18.dp), strokeWidth = 2.dp, color = MaterialTheme.colorScheme.background)
                    else Icon(Icons.Filled.ArrowUpward, contentDescription = tr("发送", "Send"), tint = MaterialTheme.colorScheme.background, modifier = Modifier.size(18.dp))
                }
            }
        }
    }
}

/** 「新结论」的看到哪了：保留符号以兼容旧引用 */
object AssistantSeen {
    private var last = ""
    fun take(): String { val prev = last; last = java.time.Instant.now().toString(); return prev }
}

@Composable
private fun Hint(text: String) {
    Text(text, style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.fillMaxWidth().padding(24.dp))
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun AsCardShell(
    client: OwnwardClient,
    g: AsThread,
    st: AssistantState,
    lookup: TaskLookup,
    work: List<WorkItem>,
    expanded: Boolean,
    focus: Boolean,
    continuing: Boolean,
    unreadIds: List<String>,
    consults: List<AssistantActivity>,
    topics: List<ai.ownward.app.data.TopicView>,
    replyInput: String,
    onReplyInput: (String) -> Unit,
    replyAttachments: AssistantDraftAttachments,
    onPickReplyImages: () -> Unit,
    onPickReplyFiles: () -> Unit,
    onRemoveReplyImage: (Uri) -> Unit,
    onRemoveReplyUpload: (String) -> Unit,
    sending: Boolean,
    onToggleExpand: (pinOpen: Boolean) -> Unit,
    onStartContinue: () -> Unit,
    onCancelContinue: () -> Unit,
    enginePicker: @Composable () -> Unit,
    onSendReply: () -> Unit,
    onArchive: (Boolean) -> Unit,
    onAnswer: suspend (askId: String, text: String, picks: List<AskUserPick>) -> Boolean,
    onOpenTask: (String) -> Unit,
    onChoose: (String, String) -> Unit,
    onResend: (AssistantMsg) -> Unit,
    onSelfDispatch: () -> Unit,
) {
    val s = asThreadState(g, st, lookup)
    val tone = when (s.key) { "run" -> ownwardColors.Success; "ask" -> ownwardColors.Warn; "bad" -> ownwardColors.Danger; else -> MaterialTheme.colorScheme.onSurfaceVariant }
    val resolved = st.resolvedAsks.toSet()
    val turns = if (g.turns.isNotEmpty()) g.turns else listOf(AsTurn(g.key, g.user, g.items, g.lastTs))
    val title = threadBriefTitle(g)
    val role = threadPrimaryRole(g)
    val latestDispatch = g.items.lastOrNull { it.dispatch != null }?.dispatch
    val shiftTaskId = threadShiftTaskId(g)
    val archived = isThreadArchived(g, st)
    val canArchive = !archived && (s.key == "done" || s.key == "bad")

    if (!expanded) {
        Surface(
            shape = RoundedCornerShape(14.dp),
            color = ownwardColors.Surface1,
            border = BorderStroke(if (focus) 1.5.dp else 1.dp, if (focus) MaterialTheme.colorScheme.primary else ownwardColors.OutlineFaint),
            modifier = Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 5.dp),
        ) {
            Column(Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Column(
                    Modifier.fillMaxWidth().clickable { onToggleExpand(false) },
                    verticalArrangement = Arrangement.spacedBy(5.dp),
                ) {
                    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                        Text(s.label, style = MaterialTheme.typography.labelSmall, color = tone,
                            modifier = Modifier.background(tone.copy(alpha = 0.12f), RoundedCornerShape(6.dp)).padding(horizontal = 6.dp, vertical = 2.dp))
                        if (unreadIds.isNotEmpty()) {
                            Text(tr("新结论", "New result"), style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.primary, fontWeight = FontWeight.Bold)
                        }
                        if (turns.size > 1) Text(tr("${turns.size} 轮", "${turns.size} turns"), style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                        Spacer(Modifier.weight(1f))
                        if (g.lastTs.isNotEmpty()) Text(timeAgoIso(g.lastTs), style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                    }
                    Text(
                        title.ifEmpty { tr("较早的一问", "Earlier question") },
                        style = MaterialTheme.typography.bodyMedium,
                        fontWeight = FontWeight.SemiBold,
                        maxLines = 2,
                        overflow = TextOverflow.Ellipsis,
                    )
                    val summary = threadSummaryText(g)
                    if (summary.isNotEmpty() && summary != title) {
                        Text(summary, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 2, overflow = TextOverflow.Ellipsis)
                    }
                }
                if (latestDispatch != null) {
                    AsDispatchRow(latestDispatch, work, onOpenTask)
                }
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                    if (role != null) {
                        Text(
                            role.first,
                            style = MaterialTheme.typography.labelSmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                            modifier = Modifier.background(ownwardColors.Surface2, RoundedCornerShape(999.dp)).padding(horizontal = 8.dp, vertical = 2.dp),
                        )
                    }
                    Spacer(Modifier.weight(1f))
                    if (canArchive) {
                        TextButton(onClick = { onArchive(true) }) {
                            Icon(Icons.Filled.Check, contentDescription = null, tint = ownwardColors.Success, modifier = Modifier.size(14.dp))
                            Spacer(Modifier.width(3.dp))
                            Text(tr("完成", "Done"), style = MaterialTheme.typography.labelSmall, color = ownwardColors.Success)
                        }
                    } else if (archived) {
                        TextButton(onClick = { onArchive(false) }) {
                            Text(tr("放回案头", "Restore"), style = MaterialTheme.typography.labelSmall)
                        }
                    }
                    if (latestDispatch == null && shiftTaskId.isNotEmpty()) {
                        TextButton(onClick = { onOpenTask(shiftTaskId) }) { Text(tr("打开会话", "Open session"), style = MaterialTheme.typography.labelSmall) }
                    }
                    if (g.user != null) {
                        TextButton(onClick = onStartContinue) { Text(tr("接着说", "Follow up"), style = MaterialTheme.typography.labelSmall) }
                    }
                    TextButton(onClick = { onToggleExpand(false) }) { Text(tr("展开", "Expand"), style = MaterialTheme.typography.labelSmall) }
                }
            }
        }
        return
    }

    Surface(
        shape = RoundedCornerShape(14.dp),
        color = ownwardColors.Surface1,
        border = BorderStroke(
            if (focus || s.key == "ask") 1.5.dp else 1.dp,
            when {
                focus -> MaterialTheme.colorScheme.primary
                s.key == "ask" -> ownwardColors.Warn.copy(alpha = 0.65f)
                else -> ownwardColors.OutlineFaint
            },
        ),
        modifier = Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 5.dp),
    ) {
        Column(Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                Text(s.label, style = MaterialTheme.typography.labelSmall, color = tone,
                    modifier = Modifier.background(tone.copy(alpha = 0.12f), RoundedCornerShape(6.dp)).padding(horizontal = 6.dp, vertical = 2.dp))
                if (unreadIds.isNotEmpty()) Text(tr("新结论", "New result"), style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.primary, fontWeight = FontWeight.Bold)
                if (turns.size > 1) Text(tr("${turns.size} 轮", "${turns.size} turns"), style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                Spacer(Modifier.weight(1f))
                if (g.lastTs.isNotEmpty()) Text(timeAgoIso(g.lastTs), style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                TextButton(onClick = { onToggleExpand(false) }) { Text(tr("收起", "Collapse"), style = MaterialTheme.typography.labelSmall) }
            }
            if (consults.isNotEmpty()) ConsultCard(consults)
            topics.forEach { tp -> TopicCard(tp, work, onOpenTask) }
            turns.forEachIndexed { idx, turn ->
                if (idx > 0) Box(Modifier.fillMaxWidth().height(1.dp).background(ownwardColors.OutlineFaint))
                val u = turn.user
                if (u != null) {
                    val longUser = u.text.length > 300 || u.text.count { it == '\n' } >= 6
                    var userOpen by rememberSaveable(u.id) { mutableStateOf(false) }
                    Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                        if (u.text.isNotBlank()) {
                            Surface(shape = RoundedCornerShape(12.dp), color = ownwardColors.UserBubble) {
                                SelectionContainer {
                                    Text(
                                        u.text,
                                        style = MaterialTheme.typography.bodyMedium,
                                        maxLines = if (longUser && !userOpen) 6 else Int.MAX_VALUE,
                                        overflow = if (longUser && !userOpen) TextOverflow.Ellipsis else TextOverflow.Clip,
                                        modifier = Modifier.padding(horizontal = 12.dp, vertical = 8.dp),
                                    )
                                }
                            }
                            if (longUser) {
                                TextButton(
                                    onClick = { userOpen = !userOpen },
                                    contentPadding = PaddingValues(horizontal = 4.dp, vertical = 0.dp),
                                ) {
                                    Text(
                                        if (userOpen) tr("收起", "Collapse") else tr("展开问题", "Show full question"),
                                        style = MaterialTheme.typography.labelSmall,
                                    )
                                }
                            }
                        }
                        if (u.images.isNotEmpty()) AssistantMessageImages(u.id, u.images.size, client)
                        if (u.uploads.isNotEmpty()) AssistantMessageUploads(u.uploads)
                    }
                    if (u.id in st.orphans) Row(verticalAlignment = Alignment.CenterVertically) {
                        Text(tr("这句没处理完（daemon 重启了）", "This one wasn't finished (the daemon restarted)"), style = MaterialTheme.typography.bodySmall, color = ownwardColors.Danger, modifier = Modifier.weight(1f))
                        OutlinedButton(onClick = { onResend(u) }) { Text(tr("重发", "Resend")) }
                    }
                } else if (idx == 0 && turn.items.any { !it.replyTo.isNullOrEmpty() }) {
                    Text(tr("较早的一问（已不在最近的记录里）", "An earlier question (no longer in the recent history)"), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                }
                turn.items.forEach { m ->
                    when {
                        m.error -> Text(m.text, style = MaterialTheme.typography.bodySmall, color = ownwardColors.Danger)
                        m.report != null -> AsReport(m, onOpenTask)
                        else -> Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                                Text("Ownward", style = MaterialTheme.typography.labelMedium, fontWeight = FontWeight.Bold, color = MaterialTheme.colorScheme.onSurfaceVariant)
                                if (m.mode == "simple") SimpleModeChip()
                            }
                            val askUser = m.askUser
                            if (askUser != null) AskUserCard(askUser) { text, picks -> onAnswer(askUser.id, text, picks) }
                            else if (m.text.isNotBlank()) SelectionContainer { MarkdownText(m.text) }
                            m.dispatch?.let { d -> AsDispatchRow(d, work, onOpenTask) }
                            m.ask?.let { a ->
                                val done = m.id in resolved
                                Text(a.instruction, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                                FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                                    a.options.forEach { o -> Button(enabled = !done, onClick = { onChoose(m.id, o.roleId) }) { Text(o.name) } }
                                    OutlinedButton(enabled = !done, onClick = onSelfDispatch) { Text(tr("我自己派…", "Dispatch it myself…")) }
                                }
                                if (done) Text(tr("已处理", "Handled"), style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                            }
                        }
                    }
                }
            }

            if (continuing) {
                val canReply = !sending && replyAttachments.uploadingCount == 0 && (replyInput.trim().isNotEmpty() || replyAttachments.hasAny)
                Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    Box(Modifier.fillMaxWidth().height(1.dp).background(ownwardColors.OutlineFaint))
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Text(tr("卡内追问", "In-card follow-up"), style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.primary, fontWeight = FontWeight.SemiBold)
                        Spacer(Modifier.weight(1f))
                        enginePicker()
                        TextButton(onClick = onCancelContinue) { Text(tr("取消", "Cancel"), style = MaterialTheme.typography.labelSmall) }
                    }
                    DraftAttachmentsStrip(replyAttachments, onRemoveReplyImage, onRemoveReplyUpload)
                    OutlinedTextField(
                        value = replyInput,
                        onValueChange = onReplyInput,
                        placeholder = { Text(tr("接着这件事说…", "Follow up on this card…"), style = MaterialTheme.typography.bodySmall) },
                        minLines = 1,
                        maxLines = 5,
                        modifier = Modifier.fillMaxWidth(),
                    )
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        AttachmentActionButtons(
                            enabled = !sending,
                            imageCount = replyAttachments.images.size,
                            uploadCount = replyAttachments.uploads.size,
                            onPickImages = onPickReplyImages,
                            onPickFiles = onPickReplyFiles,
                        )
                        Spacer(Modifier.weight(1f))
                        IconButton(
                            enabled = canReply,
                            onClick = onSendReply,
                            modifier = Modifier
                                .size(36.dp)
                                .background(if (canReply) MaterialTheme.colorScheme.onBackground else ownwardColors.Outline, CircleShape),
                        ) {
                            if (sending) CircularProgressIndicator(Modifier.size(16.dp), strokeWidth = 2.dp, color = MaterialTheme.colorScheme.background)
                            else Icon(Icons.Filled.ArrowUpward, contentDescription = tr("发送", "Send"), tint = MaterialTheme.colorScheme.background, modifier = Modifier.size(16.dp))
                        }
                    }
                }
            }

            Row(verticalAlignment = Alignment.CenterVertically) {
                if (g.user != null && !continuing) {
                    TextButton(onClick = onStartContinue) { Text(tr("接着这件事说", "Follow up"), style = MaterialTheme.typography.labelSmall) }
                }
                if (shiftTaskId.isNotEmpty()) {
                    TextButton(onClick = { onOpenTask(shiftTaskId) }) { Text(tr("打开完整会话", "Open full session"), style = MaterialTheme.typography.labelSmall) }
                }
                Spacer(Modifier.weight(1f))
                if (canArchive) {
                    TextButton(onClick = { onArchive(true) }) {
                        Icon(Icons.Filled.Check, contentDescription = null, tint = ownwardColors.Success, modifier = Modifier.size(14.dp))
                        Spacer(Modifier.width(3.dp))
                        Text(tr("完成", "Done"), style = MaterialTheme.typography.labelSmall, color = ownwardColors.Success)
                    }
                } else if (archived) {
                    TextButton(onClick = { onArchive(false) }) {
                        Text(tr("放回案头", "Restore"), style = MaterialTheme.typography.labelSmall)
                    }
                }
            }
        }
    }
}

@Composable
private fun AsDispatchRow(d: ai.ownward.app.data.AssistantDispatch, work: List<WorkItem>, onOpenTask: (String) -> Unit) {
    val card = work.firstOrNull { x -> x.id == d.taskId || x.links.sessionId == d.taskId }
    val name = d.roleName?.ifEmpty { null } ?: d.project?.ifEmpty { null } ?: tr("任务", "Task")
    Surface(shape = RoundedCornerShape(12.dp), color = ownwardColors.Surface2, modifier = Modifier.fillMaxWidth().clickable { onOpenTask(d.taskId) }) {
        Row(Modifier.padding(10.dp), verticalAlignment = Alignment.CenterVertically) {
            RoleAvatar(firstChar(name), roleColor(d.roleName, d.project), size = 30)
            Spacer(Modifier.width(10.dp))
            Column(Modifier.weight(1f)) {
                Text(name + "  ·  " + if (d.mode == "follow") tr("追加到已有会话", "Added to an existing session") else tr("新任务", "New task"), style = MaterialTheme.typography.bodySmall, fontWeight = FontWeight.SemiBold)
                if (card != null) StatusLine(itemStatus(card))
                Text(card?.title ?: d.taskId, style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 1, overflow = TextOverflow.Ellipsis)
            }
            Text("›", color = MaterialTheme.colorScheme.onSurfaceVariant)
        }
    }
}

@Composable
private fun AsReport(m: AssistantMsg, onOpenTask: (String) -> Unit) {
    var open by remember { mutableStateOf(false) }
    val r = m.report!!
    val f = reportFold(m.text)
    val tail = when (r.outcome) { "interrupted" -> tr(" · 被停掉了", " · stopped"); "unknown" -> tr(" · 结果未知", " · unknown result"); "cancelled" -> tr(" · 没有下发", " · not dispatched"); else -> "" }
    Surface(shape = RoundedCornerShape(12.dp), color = ownwardColors.Surface2, border = BorderStroke(1.dp, ownwardColors.OutlineFaint)) {
        Column(Modifier.fillMaxWidth().padding(10.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
            Text((r.roleName?.ifEmpty { null } ?: r.project?.ifEmpty { null } ?: tr("角色", "Role")) + tr(" 的结论", "'s result") + tail, style = MaterialTheme.typography.labelMedium, fontWeight = FontWeight.Bold)
            SelectionContainer { MarkdownText(if (f.folded && !open) f.short else m.text) }
            if (r.truncated) {
                Text(
                    tr("内容较长，这里只有前面一部分", "This is long; only the beginning is shown here"),
                    style = MaterialTheme.typography.labelSmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
            Row(verticalAlignment = Alignment.CenterVertically) {
                if (f.folded || open) TextButton(onClick = { open = !open }) { Text(if (open) tr("收起", "Collapse") else tr("展开全文", "Show all"), style = MaterialTheme.typography.labelSmall) }
                Spacer(Modifier.weight(1f))
                TextButton(onClick = { onOpenTask(r.taskId) }) { Text(tr("打开完整会话 ›", "Open full session ›"), style = MaterialTheme.typography.labelSmall) }
            }
        }
    }
}
