package ai.ownward.app.ui

import ai.ownward.app.R
import ai.ownward.app.data.ActiveEngineSpec
import ai.ownward.app.data.AgentRole
import ai.ownward.app.data.ApiException
import ai.ownward.app.data.AskUserPick
import ai.ownward.app.data.AssistantMsg
import ai.ownward.app.data.AssistantResult
import ai.ownward.app.data.AssistantState
import ai.ownward.app.data.AssistantTurnControl
import ai.ownward.app.data.AssistantUpload
import ai.ownward.app.data.ImageEncoder
import ai.ownward.app.data.OutImage
import ai.ownward.app.data.OwnwardClient
import ai.ownward.app.data.ReadUploadResult
import ai.ownward.app.data.RoleDetailFull
import ai.ownward.app.data.StateSnapshot
import ai.ownward.app.data.UploadLimits
import ai.ownward.app.data.UploadReader
import ai.ownward.app.data.WorkItem
import ai.ownward.app.data.WorkSnapshotOrder
import ai.ownward.app.ui.theme.ownwardColors
import android.net.Uri
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.PickVisualMediaRequest
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.verticalScroll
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
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.filled.KeyboardArrowDown
import androidx.compose.material.icons.outlined.Archive
import androidx.compose.material3.Button
import androidx.compose.material3.CenterAlignedTopAppBar
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Scaffold
import androidx.compose.material3.SnackbarDuration
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.SnackbarResult
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBarDefaults
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.MutableState
import androidx.compose.runtime.DisposableEffect
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.repeatOnLifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.compose.runtime.getValue
import androidx.compose.runtime.setValue
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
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
    var roles by remember(client) { mutableStateOf<List<AgentRole>?>(null) }
    val workOrder = remember(client) { WorkSnapshotOrder(polling = true) }
    var recentItems by remember(client) { mutableStateOf<List<WorkItem>>(emptyList()) }
    var error by remember { mutableStateOf<String?>(null) }
    var q by rememberSaveable { mutableStateOf("") }
    LaunchedEffect(client) {
        runCatching { client.roles() }.onSuccess { roles = it.roles }.onFailure { if (it !is CancellationException) error = it.message }
        val request = workOrder.beginRequest()
        runCatching { client.workItems() }.onSuccess {
            if (workOrder.receive(it, request) == WorkSnapshotOrder.Result.APPLY) recentItems = it.items
        }
    }
    val groups = remember(roles, recentItems, q) { contactGroups(roles, recentFromWork(recentItems), q) }
    ModalBottomSheet(onDismissRequest = onDismiss, sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true)) {
        Column(Modifier.fillMaxWidth().navigationBarsPadding()) {
            Text(tr("新建会话", "New chat"), style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.Bold, modifier = Modifier.padding(horizontal = 16.dp, vertical = 4.dp))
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
 * 主助手 → POST /api/assistant/send {text, newThread:true}；角色 → POST /api/assistant/dispatch-role {roleId, text}。
 * 成功后直接进入返回的会话，返回键回到新建前的位置。
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun DraftScreen(client: OwnwardClient, target: String, name: String, sub: String, initialText: String = "", onBack: () -> Unit, onSent: (String?) -> Unit) {
    val snackbar = remember { SnackbarHostState() }
    val isAssistant = target == "assistant"
    Scaffold(
        containerColor = MaterialTheme.colorScheme.background,
        snackbarHost = { SnackbarHost(snackbar) },
        topBar = {
            CenterAlignedTopAppBar(
                title = { Text(tr("新建会话", "New chat"), style = MaterialTheme.typography.titleSmall) },
                navigationIcon = { IconButton(onClick = onBack) { Icon(Icons.AutoMirrored.Filled.ArrowBack, tr("返回", "Back")) } },
                colors = TopAppBarDefaults.centerAlignedTopAppBarColors(containerColor = Color.Transparent),
                modifier = Modifier.glassBar(),
            )
        },
        bottomBar = {
            ConversationComposer(client, target, name, snackbar, initialText = initialText, onSent = onSent)
        },
    ) { padding ->
        Column(Modifier.fillMaxSize().padding(padding).verticalScroll(rememberScrollState()).padding(24.dp), horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(8.dp)) {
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

/** 新建和续聊共用输入、模型选择、附件草稿。请求失败保留草稿及其幂等 ID，避免重复下发。 */
@Composable
private fun ConversationComposer(
    client: OwnwardClient,
    target: String,
    name: String,
    snackbar: SnackbarHostState,
    threadKey: String? = null,
    replyEngine: ActiveEngineSpec? = null,
    timezone: String? = null,
    initialText: String = "",
    onEditing: () -> Unit = {},
    onNewChat: () -> Unit = {},
    quoteDraft: QuoteDraft? = null,
    onClearQuote: () -> Unit = {},
    quoteBlocked: Boolean = false,
    sendingState: MutableState<Boolean> = remember { mutableStateOf(false) },
    onSent: (String?) -> Unit,
) {
    var input by rememberSaveable(target, threadKey) { mutableStateOf(initialText) }
    var pendingImages by remember(target) { mutableStateOf<List<Pair<Uri, OutImage>>>(emptyList()) }
    var uploadScope by remember(target) { mutableStateOf<String?>(null) }
    var pendingUploads by remember(target) { mutableStateOf<List<AssistantUpload>>(emptyList()) }
    var uploadingCount by remember(target) { mutableStateOf(0) }
    var newEngine by remember(target) { mutableStateOf<ActiveEngineSpec?>(null) }
    var sending by sendingState
    var mutationId by rememberSaveable(input, newEngine, pendingImages, pendingUploads, quoteDraft, threadKey) { mutableStateOf<String?>(null) }
    var processingAttachment by remember { mutableStateOf(false) }
    val scope = rememberCoroutineScope()
    val context = LocalContext.current
    val roleId = target.removePrefix("role:")
    val isAssistant = target == "assistant"

    // 新建和已有话题的默认引擎可能不同。只展示服务端给出的默认值，发送仍然只传手选的覆盖。
    var state by remember(client, target) { mutableStateOf<StateSnapshot?>(null) }
    var role by remember(client, target) { mutableStateOf<RoleDetailFull?>(null) }
    if (threadKey == null) {
        Poller(key = client to target) {
            state = runCatching { client.state() }.getOrNull()
            60_000L
        }
        if (!isAssistant && state != null && state?.activeEngine?.provider.isNullOrBlank()) {
            LaunchedEffect(client, roleId) { role = runCatching { client.roleDetail(roleId).role }.getOrNull() }
        }
    }
    val defaultEngine = when {
        threadKey != null -> replyEngine
        isAssistant -> state?.assistantEngine
        else -> state?.roleDefault(role)
    }
    val fast = rememberCodexFast(client)
    val displayedEngine = newEngine ?: defaultEngine
    val photoPicker = rememberLauncherForActivityResult(
        ActivityResultContracts.PickMultipleVisualMedia(ImageEncoder.MAX_IMAGES),
    ) { uris ->
        if (uris.isEmpty()) return@rememberLauncherForActivityResult
        scope.launch {
            processingAttachment = true
            val remaining = (ImageEncoder.MAX_IMAGES - pendingImages.size).coerceAtLeast(0)
            val encoded = try {
                uris.take(remaining).mapNotNull { uri -> ImageEncoder.fromUri(context, uri)?.let { uri to it } }
            } finally { processingAttachment = false }
            pendingImages = (pendingImages + encoded).take(ImageEncoder.MAX_IMAGES)
            if (uris.size > remaining) {
                snackbar.showSnackbar(tr("一条消息最多 ${ImageEncoder.MAX_IMAGES} 张图", "Up to ${ImageEncoder.MAX_IMAGES} images per message"))
            } else if (encoded.size < uris.size) {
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
        if (sending || processingAttachment || uploadingCount > 0) return
        processingAttachment = true
        scope.launch {
            try {
                val res = client.removeUpload(sc, fileName)
                if (!res.ok) error(res.msg.ifBlank { tr("移除失败", "Failed to remove") })
                pendingUploads = pendingUploads.filterNot { it.name == fileName }
            } catch (e: Exception) {
                if (e is CancellationException) throw e
                snackbar.showSnackbar(e.message ?: tr("移除失败", "Failed to remove"))
            } finally { processingAttachment = false }
        }
    }

    fun send() {
        if (client.codexFast.state.value.blocksSend(displayedEngine?.provider)) return
        val text = input.trim()
        val imgs = pendingImages.map { it.second }
        val sc = uploadScope?.takeIf { pendingUploads.isNotEmpty() }
        if ((text.isEmpty() && imgs.isEmpty() && sc == null) || sending || processingAttachment || uploadingCount > 0) return
        if (quoteDraft != null && (quoteBlocked || !isAssistant || !quoteDraft.allowsReply(text, threadKey))) return
        // 新版独立话题中 /new 和 /clear 只在本地开启草稿，不能把旧式分隔符发送到具体话题。
        if (isAssistant && isAssistantDivider(text, imgs.isNotEmpty() || sc != null)) {
            input = ""
            mutationId = null
            newEngine = null
            if (threadKey == null) scope.launch { snackbar.showSnackbar(tr("已开启新对话", "Started a new conversation")) }
            else onNewChat()
            return
        }
        if (text.isEmpty() && threadKey == null) {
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
                val r: AssistantResult = if (isAssistant) {
                    val cid = mutationId ?: ("m-" + java.util.UUID.randomUUID()).also { mutationId = it }
                    client.assistantSend(text, cid, threadId = threadKey, engine = newEngine, images = imgs, uploadScope = sc,
                        quote = quoteDraft?.quote)
                } else {
                    client.assistantDispatchRole(roleId, text, engine = newEngine, images = imgs, uploadScope = sc)
                }
                if (!r.ok) snackbar.showSnackbar(r.msg.ifBlank { tr("没发出去", "Not sent") })
                else {
                    mutationId = null
                    input = ""
                    pendingImages = emptyList()
                    pendingUploads = emptyList()
                    uploadScope = null
                    newEngine = null
                    onClearQuote()
                    // 引用始终留在当前话题，不借历史派发卡打开别的会话。
                    onSent(if (quoteDraft == null) newCardId(target, r) else null)
                }
            } catch (e: Exception) {
                if (e is CancellationException) throw e
                snackbar.showSnackbar(e.message ?: tr("没发出去", "Not sent"))
            } finally { sending = false }
        }
    }
    val quota = rememberQuota(client, newEngine ?: defaultEngine, timezone ?: state?.timezone)
    Column(Modifier.glassBar()) {
        Row(
            Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 2.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Box(Modifier.weight(1f)) {
                DraftEnginePicker(client, newEngine, defaultLabel = defaultEngine?.pickerLabel) { newEngine = it }
            }
            if (displayedEngine?.provider == "codex") CodexFastButton(client, fast, displayedEngine.model, !sending) { snackbar.showSnackbar(it) }
            else if (quota != null) QuotaButton(quota, Modifier.weight(1.65f, fill = false))
        }
        if (displayedEngine?.provider == "codex" && quota != null) QuotaButton(quota, Modifier.padding(horizontal = 12.dp))
        OwnwardComposer(
            input = input,
            onInput = { input = it; if (it.isNotEmpty()) onEditing() },
            pendingImages = pendingImages,
            onRemoveImage = { uri -> if (!sending) pendingImages = pendingImages.filterNot { it.first == uri } },
            onPickImages = { onEditing(); photoPicker.launch(PickVisualMediaRequest(ActivityResultContracts.PickVisualMedia.ImageOnly)) },
            canSend = !sending && !processingAttachment && !(quoteDraft != null && quoteBlocked) && !fast.blocksSend(displayedEngine?.provider),
            quoteDraft = quoteDraft,
            onClearQuote = onClearQuote,
            busy = sending || processingAttachment,
            placeholder = when {
                threadKey != null -> tr("继续这段对话…", "Reply…")
                isAssistant -> tr("跟 $name 说要办的事", "Tell $name what needs doing")
                else -> tr("交给 $name 的事", "Something for $name")
            },
            onSend = ::send,
            pendingUploads = pendingUploads,
            uploadingCount = uploadingCount,
            onRemoveUpload = if (sending || uploadingCount > 0 || processingAttachment) null else ::removeUpload,
            onPickFiles = { onEditing(); filePicker.launch(arrayOf("*/*")) },
        )
    }
}

/** 单个主助手话题始终绑定根 key；不让轮询、筛选和其他会话操作改变发送对象。 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun AssistantScreen(
    client: OwnwardClient,
    focusKey: String,
    onBack: () -> Unit,
    onOpenTask: (String) -> Unit,
    onSelfDispatch: () -> Unit,
    pendingSessionIds: List<String>,
    approvalCenter: ApprovalCenter,
    initialAction: String?,
    onHandoff: (String) -> Unit,
    onNewChat: (String) -> Unit,
) {
    val fast by client.codexFast.state.collectAsState()
    val scope = rememberCoroutineScope()
    val snackbar = remember { SnackbarHostState() }
    val listState = rememberLazyListState()
    var st by remember { mutableStateOf<AssistantState?>(null) }
    val workOrder = remember(client, focusKey) { WorkSnapshotOrder(polling = true) }
    var work by remember(client, focusKey) { mutableStateOf<List<WorkItem>?>(null) }
    var assistantName by remember { mutableStateOf("Ownward") }
    var timezone by remember(client) { mutableStateOf<String?>(null) }
    var error by remember { mutableStateOf<String?>(null) }
    var refreshing by remember { mutableStateOf(0) }
    var archiving by remember { mutableStateOf(false) }
    var following by remember { mutableStateOf(true) }
    val thread = remember(st, focusKey) { focusedThread(st, focusKey) }
    val controls = remember(st, thread) { if (thread != null) chatControls(st, thread) else emptyList() }
    val archived = thread?.let { isThreadArchived(it, st) } == true
    // 只在当前访问响应自己发起的动作。历史深链、返回和后台期间迟到的回执不改变路由。
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    var visit by remember { mutableIntStateOf(0) }
    var handoff by remember(client, focusKey) { mutableStateOf(initialAction) }
    val submittedHere = visit
    fun arm(id: String?) {
        if (submittedHere == visit && lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED)) handoff = id
    }
    DisposableEffect(lifecycle) {
        val observer = LifecycleEventObserver { _, event ->
            if (event == Lifecycle.Event.ON_PAUSE) { visit++; handoff = null }
        }
        lifecycle.addObserver(observer)
        onDispose { lifecycle.removeObserver(observer) }
    }
    val decisions = approvalCenter.pending.filter { d ->
        thread != null && when (d.workItemId) {
            null -> false
            "" -> controls.any { c -> c.active?.sessionId?.let { it.isNotEmpty() && (it == d.sessionId || it == d.taskId) } == true }
            else -> d.workItemId == "as:${thread.key}"
        }
    }
    val approvalsReady = approvalCenter.loaded || approvalCenter.disabled
    var quoteDraft by rememberSaveable(focusKey, stateSaver = QuoteDraft.saver) { mutableStateOf<QuoteDraft?>(null) }
    val sending = remember(focusKey) { mutableStateOf(false) }
    val quoteBlocked = archived || !approvalsReady || decisions.isNotEmpty() || thread == null || !canContinueThread(thread)
    LaunchedEffect(st, handoff, decisions, error, approvalsReady) {
        val state = st ?: return@LaunchedEffect
        val action = handoff ?: return@LaunchedEffect
        if (thread == null || !approvalsReady || decisions.isNotEmpty() || error != null) return@LaunchedEffect
        val target = singleHandoffTarget(thread, state, action) ?: return@LaunchedEffect
        lifecycle.repeatOnLifecycle(Lifecycle.State.RESUMED) {
            if (handoff == action && submittedHere == visit) {
                handoff = null
                onHandoff(target)
            }
        }
    }
    val status = remember(st, thread, work) { thread?.let { asThreadState(it, st!!, workTaskLookup(work.orEmpty())) } }
    val canArchive = decisions.isEmpty() && thread != null && work != null && status?.key in setOf("done", "bad", "warn") &&
        !hasActiveLinkedWork(thread, work.orEmpty()) && threadTaskIds(thread).none { it in pendingSessionIds } &&
        work.orEmpty().none { it.id == "as:${thread.key}" && !canArchiveMobileItem(it) }
    LaunchedEffect(client) {
        runCatching { client.state() }.onSuccess { snapshot ->
            timezone = snapshot.timezone
            snapshot.assistantName?.takeIf { it.isNotBlank() }?.let { assistantName = it }
        }
    }
    suspend fun refresh() = coroutineScope {
        val token = ++refreshing
        val request = workOrder.beginRequest()
        val board = async { runCatching { client.workItems() } }
        try {
            val next = client.assistant(focusKey)
            if (token == refreshing) {
                st = next
                error = null
            }
        } catch (e: Exception) {
            if (e is CancellationException) throw e
            if (token == refreshing) error = e.message ?: tr("会话加载失败", "Chat unavailable")
        }
        val data = board.await().getOrNull()
        if (data != null && workOrder.receive(data, request) == WorkSnapshotOrder.Result.APPLY) work = data.items
    }
    Poller(key = focusKey) {
        refresh()
        if (visibleTurnControls(st).isNotEmpty() || st?.busy?.isNotEmpty() == true ||
            st?.activity?.any { it.state == "running" } == true) 1500L else 10_000L
    }
    LaunchedEffect(thread?.key, work != null, approvalsReady) {
        val active = thread ?: return@LaunchedEffect
        if (archived || !approvalsReady || decisions.isNotEmpty()) return@LaunchedEffect
        val ordinary = chatUnreadIds(active, work.orEmpty(), pendingSessionIds)
        if (ordinary.isNotEmpty()) {
            try { client.workItemsSeen(ordinary) }
            catch (e: Exception) {
                if (e is CancellationException) throw e
                if ((e as? ApiException)?.errorCode != "WORK_ITEM_GONE") {
                    snackbar.showSnackbar(e.message ?: tr("已读状态同步失败", "Couldn't sync read status"))
                }
            }
        }
    }

    fun archive(next: Boolean) {
        val active = thread ?: return
        if (archiving || (next && !canArchive)) return
        archiving = true
        scope.launch {
            try {
                val result = client.assistantArchive(active.key, next)
                if (!result.ok) error(result.msg.ifBlank { tr("操作失败", "Action failed") })
                refresh()
                archiving = false
                if (next && snackbar.showSnackbar(tr("已归档", "Archived"), tr("撤销", "Undo"),
                        duration = SnackbarDuration.Short) == SnackbarResult.ActionPerformed) {
                    val undo = client.assistantArchive(active.key, false, undo = result)
                    if (!undo.ok) error(undo.msg.ifBlank { tr("恢复失败", "Restore failed") })
                    refresh()
                }
            } catch (e: Exception) {
                if (e is CancellationException) throw e
                snackbar.showSnackbar(e.message ?: tr("操作失败", "Action failed"))
            } finally { archiving = false }
        }
    }
    fun post(block: suspend () -> AssistantResult, okMsg: String, askId: String? = null) {
        scope.launch {
            val r = try { block() } catch (e: ApiException) { AssistantResult(false, e.message ?: "") } catch (e: Exception) { if (e is CancellationException) throw e; AssistantResult(false, e.message ?: "") }
            if (r.ok) arm(askId ?: r.id)
            refresh()
            snackbar.showSnackbar(if (r.ok) r.msg.ifBlank { okMsg } else r.msg.ifBlank { tr("没发出去", "Not sent") })
        }
    }

    val answer: suspend (String, String, List<AskUserPick>) -> Boolean = { askId, text, picks ->
        val r = try {
            check(!client.codexFast.state.value.blocksSend(st?.replyEngine?.provider)) { tr("正在保存 Fast 设置，请稍候", "Saving Fast settings; please wait") }
            client.assistantAnswer(text, askId, picks, AskMutationIds.take(askId), thread?.key)
        }
            catch (e: Exception) { if (e is CancellationException) throw e; AssistantResult(false, e.message ?: "") }
        if (r.ok) AskMutationIds.done(askId)
        if (r.ok && r.msg != ASK_ALREADY_ANSWERED) arm(r.id)
        val note = if (r.ok) (if (r.msg == ASK_ALREADY_ANSWERED) tr("这张卡已经答过了", "This card was already answered") else tr("已提交", "Submitted"))
            else r.msg.ifBlank { tr("没发出去", "Not sent") }
        scope.launch { snackbar.showSnackbar(note) }
        refresh()
        r.ok
    }


    val consults = remember(st, thread) { activityByThread(st).byThread[thread?.key].orEmpty() }
    LaunchedEffect(listState) {
        androidx.compose.runtime.snapshotFlow {
            if (listState.isScrollInProgress) !listState.canScrollBackward else null
        }.collect { if (it != null) following = it }
    }
    LaunchedEffect(thread?.lastTs, controls.isNotEmpty()) {
        if (thread != null && following && !listState.isScrollInProgress) listState.scrollToItem(0)
    }
    Scaffold(
        containerColor = ownwardColors.Bg,
        snackbarHost = { SnackbarHost(snackbar) },
        topBar = {
            Column(Modifier.glassBar()) {
                androidx.compose.material3.TopAppBar(
                    title = {
                        Column {
                            Text(thread?.let(::threadBriefTitle)?.ifBlank { assistantName } ?: assistantName,
                                style = MaterialTheme.typography.titleMedium, maxLines = 1, overflow = TextOverflow.Ellipsis)
                            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                                Text(tr("主助手", "Assistant"), style = MaterialTheme.typography.labelMedium, color = ownwardColors.TextDim)
                                if (st?.mode == "simple") SimpleModeChip()
                                if (archived) Text(tr("已归档", "Archived"), style = MaterialTheme.typography.labelMedium, color = ownwardColors.TextDim)
                                else if (status != null) Text(status.label, style = MaterialTheme.typography.labelMedium,
                                    color = when (status.key) {
                                        "bad" -> ownwardColors.Danger
                                        "warn", "ask" -> ownwardColors.Warn
                                        "run" -> ownwardColors.Accent
                                        else -> ownwardColors.TextDim
                                    }, maxLines = 1, overflow = TextOverflow.Ellipsis)
                            }
                        }
                    },
                    navigationIcon = { IconButton(onClick = onBack) { Icon(Icons.AutoMirrored.Filled.ArrowBack, tr("返回", "Back")) } },
                    actions = {
                        if (!archived && canArchive) IconButton(onClick = { archive(true) }, enabled = !archiving) {
                            Icon(Icons.Outlined.Archive, tr("归档会话", "Archive chat"))
                        }
                    },
                    colors = TopAppBarDefaults.topAppBarColors(containerColor = Color.Transparent),
                )
                ErrorBanner(error)
                st?.breaker?.let { AssistantBreakerBanner(it) }
            }
        },
        bottomBar = {
            if (archived) {
                TextButton(onClick = { archive(false) }, enabled = !archiving, modifier = Modifier.fillMaxWidth().navigationBarsPadding()) {
                    Text(tr("恢复会话", "Restore chat"))
                }
            } else if (thread != null && canContinueThread(thread)) {
                ConversationComposer(client, "assistant", assistantName, snackbar, thread.key,
                    quoteDraft = quoteDraft, onClearQuote = { quoteDraft = null }, sendingState = sending,
                    quoteBlocked = quoteBlocked,
                    replyEngine = st?.replyEngine?.takeIf { error == null },
                    timezone = timezone,
                    onEditing = { visit++; handoff = null }, onNewChat = { onNewChat(assistantName) }) { sent ->
                    arm(sent?.removePrefix("as:"))
                    scope.launch { following = true; refresh(); listState.scrollToItem(0) }
                }
            }
        },
    ) { padding ->
        val snapshot = st
        if (thread == null || snapshot == null) {
            Column(Modifier.fillMaxWidth().padding(padding).padding(24.dp), horizontalAlignment = Alignment.CenterHorizontally) {
                if (snapshot == null && error == null) Text(tr("正在载入会话…", "Loading chat…"))
                else {
                    if (error == null) Text(tr("找不到这条会话", "Chat not found"))
                    TextButton(onClick = { scope.launch { refresh() } }) { Text(tr("重试", "Retry")) }
                }
            }
            return@Scaffold
        }
        ConversationSharing(thread.key, { thread.shareLines() }, modifier = Modifier.padding(padding),
            onQuote = if (quoteBlocked || sending.value) null else { draft ->
                visit++
                handoff = null
                quoteDraft = draft
            }) {
            LazyColumn(Modifier.fillMaxSize().hazeContent(), state = listState, reverseLayout = true,
                verticalArrangement = Arrangement.spacedBy(16.dp, Alignment.Top), contentPadding = PaddingValues(vertical = 12.dp)) {
                items(decisions.size, key = { "request-" + decisions[it].id }) { i ->
                    BoardDecision(approvalCenter, decisions[i])
                }
                if (controls.isNotEmpty()) item("control") { ThreadControls(client, snapshot, controls, snackbar) { refresh() } }
                if (consults.isNotEmpty()) item("consult") {
                    Box(Modifier.padding(horizontal = 16.dp)) { ConsultCard(consults) }
                }
                val shiftTaskId = threadShiftTaskId(thread)
                if (shiftTaskId.isNotEmpty()) item("shift") {
                    TextButton(onClick = { onOpenTask(shiftTaskId) }) { Text(tr("打开完整会话", "Open full chat")) }
                }
                items(thread.turns.size, key = { "turn-" + thread.turns[thread.turns.lastIndex - it].key }) { i ->
                    val idx = thread.turns.lastIndex - i
                    AssistantTurn(client, thread.turns[idx], idx, assistantName, snapshot, work.orEmpty(), !archived && !fast.blocksSend(snapshot.replyEngine?.provider), answer,
                        onOpenTask = onOpenTask,
                        onChoose = { askId, roleId -> post({ client.assistantChoose(askId, roleId) }, tr("已派出", "Dispatched"), askId) },
                        onResend = { message ->
                            post({
                                check(!client.codexFast.state.value.blocksSend(st?.replyEngine?.provider)) { tr("正在保存 Fast 设置，请稍候", "Saving Fast settings; please wait") }
                                client.assistantSend(message.text, "m-" + java.util.UUID.randomUUID(), resendOf = message.id, threadId = thread.key)
                            },
                                tr("已重发", "Resent"))
                        },
                        onSelfDispatch = onSelfDispatch,
                    )
                }
            }
            if (!following) {
                IconButton(onClick = { scope.launch { following = true; listState.scrollToItem(0) } },
                    modifier = Modifier.align(Alignment.BottomEnd).padding(12.dp).background(ownwardColors.Surface2, CircleShape)) {
                    Icon(Icons.Filled.KeyboardArrowDown, tr("跳到最新消息", "Jump to latest"))
                }
            }
        }
    }
}

@Composable
internal fun ThreadControls(
    client: OwnwardClient,
    state: AssistantState?,
    controls: List<AssistantTurnControl>,
    snackbar: SnackbarHostState,
    refresh: suspend () -> Unit,
) {
    val scope = rememberCoroutineScope()
    var stoppingTargets by remember { mutableStateOf(setOf<String>()) }
    var busyControlTargets by remember { mutableStateOf(setOf<String>()) }
    fun runControl(action: String, target: String, confirm: String? = null) {
        if (target.isEmpty() || target in busyControlTargets) return
        busyControlTargets = busyControlTargets + target
        if (action == "stop") stoppingTargets = stoppingTargets + target
        scope.launch {
            try {
                val res = client.assistantControl(action, target, confirm)
                if (!res.ok) {
                    snackbar.showSnackbar(res.msg.ifBlank { tr("操作失败", "Action failed") })
                } else {
                    val okMsg = when (action) {
                        "stop" -> tr("已发送停止信号", "Stop requested")
                        "withdraw" -> tr("已撤回排队消息", "Queued message withdrawn")
                        else -> tr("已结束异常等待", "Stalled turn resolved")
                    }
                    snackbar.showSnackbar(res.msg.ifBlank { okMsg })
                }
            } catch (e: Exception) {
                if (e is CancellationException) throw e
                snackbar.showSnackbar(e.message ?: tr("操作失败", "Action failed"))
            } finally {
                busyControlTargets = busyControlTargets - target
                if (action == "stop") stoppingTargets = stoppingTargets - target
                refresh()
            }
        }
    }


    AssistantTurnControlsSection(state, controls, stoppingTargets, busyControlTargets,
        onStop = { runControl("stop", it) },
        onWithdraw = { runControl("withdraw", it) },
        onResolve = { runControl("resolve", it, "MARK_UNKNOWN_OUTCOME") },
    )
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun AssistantTurn(
    client: OwnwardClient,
    turn: AsTurn,
    idx: Int,
    assistantName: String,
    st: AssistantState,
    work: List<WorkItem>,
    writable: Boolean,
    onAnswer: suspend (askId: String, text: String, picks: List<AskUserPick>) -> Boolean,
    onOpenTask: (String) -> Unit,
    onChoose: (String, String) -> Unit,
    onResend: (AssistantMsg) -> Unit,
    onSelfDispatch: () -> Unit,
) {
    val resolved = st.resolvedAsks.toSet()
    Column(Modifier.fillMaxWidth().padding(horizontal = 16.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
        Text(timeAgoIso(turn.lastTs), style = MaterialTheme.typography.labelMedium, color = ownwardColors.TextDim,
            modifier = Modifier.align(Alignment.CenterHorizontally))
        val u = turn.user
        if (u != null) {
            val longUser = u.text.length > 300 || u.text.count { it == '\n' } >= 6
            var userOpen by rememberSaveable(u.id) { mutableStateOf(false) }
            Column(
                Modifier.align(Alignment.End).padding(start = 24.dp),
                horizontalAlignment = Alignment.End,
                verticalArrangement = Arrangement.spacedBy(4.dp),
            ) {
                if (u.text.isNotBlank()) {
                    val body = parseUserMessage(u.text).body
                    MessageBody(body, line = ShareLine(u.id, true, u.text), capture = !longUser || userOpen,
                        source = u.quoteSource(body), sentQuote = u.quote) {
                        Surface(shape = RoundedCornerShape(12.dp), color = ownwardColors.UserBubble) {
                            UserMessageContent(
                                text = u.text,
                                compact = true,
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
                if (writable) OutlinedButton(onClick = { onResend(u) }) { Text(tr("重发", "Resend")) }
            }
        } else if (idx == 0 && turn.items.any { !it.replyTo.isNullOrEmpty() }) {
            Text(tr("较早的一问（已不在最近的记录里）", "An earlier question (no longer in the recent history)"), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
        }
        turn.items.forEach { m ->
            val bodyText = if (m.shift != null) shiftMessageBody(m) else m.text
            when {
                isRealErrorMsg(m) -> {
                    MessageBody(bodyText) { InlineText(rememberInline(bodyText, plain = true), style = MaterialTheme.typography.bodySmall, color = ownwardColors.Danger) }
                    if (writable && u != null && u.id !in st.orphans && u.answers == null && m.delivery != "withdrawn") {
                        OutlinedButton(onClick = { onResend(u) }) { Text(tr("重发", "Resend")) }
                    }
                }
                isShiftAlertMsg(m) -> Surface(
                    shape = RoundedCornerShape(10.dp),
                    color = ownwardColors.Warn.copy(alpha = 0.10f),
                    border = BorderStroke(1.dp, ownwardColors.Warn.copy(alpha = 0.45f)),
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    Box(Modifier.padding(10.dp)) {
                        MessageBody(bodyText, line = ShareLine(m.id, false, bodyText), source = m.quoteSource(bodyText)) { MarkdownText(bodyText) }
                    }
                }
                m.report != null -> AsReport(m, onOpenTask)
                else -> Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                        Text(assistantName, style = MaterialTheme.typography.labelMedium, fontWeight = FontWeight.Bold, color = MaterialTheme.colorScheme.onSurfaceVariant)
                        if (m.mode == "simple") SimpleModeChip()
                    }
                    val askUser = m.askUser
                    if (askUser != null && (writable || askUser.answer != null)) AskUserCard(askUser) { text, picks -> onAnswer(askUser.id, text, picks) }
                    else if (bodyText.isNotBlank()) MessageBody(bodyText, line = if (askUser == null) ShareLine(m.id, false, bodyText) else null,
                        source = m.quoteSource(bodyText), sentQuote = m.quote) { MarkdownText(bodyText) }
                    m.dispatch?.let { d -> AsDispatchRow(d, work, onOpenTask) }
                    m.ask?.let { a ->
                        val done = m.id in resolved
                        Text(a.instruction, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                        FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                            a.options.forEach { o -> Button(enabled = writable && !done, onClick = { onChoose(m.id, o.roleId) }) { Text(o.name) } }
                            OutlinedButton(enabled = writable && !done, onClick = onSelfDispatch) { Text(tr("我自己派…", "Dispatch it myself…")) }
                        }
                        if (done) Text(tr("已处理", "Handled"), style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                    }
                }
            }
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

@Composable
private fun AssistantMessageUploads(uploads: List<AssistantUpload>) {
    if (uploads.isEmpty()) return
    UserFileCards(
        files = remember(uploads) { uploadsToAttachments(uploads) },
        modifier = Modifier.padding(top = 4.dp),
    )
}

@Composable
internal fun AssistantBreakerBanner(incident: ai.ownward.app.data.BreakerIncident) {
    val paused = incident.status == "paused"
    Surface(
        shape = RoundedCornerShape(12.dp),
        color = ownwardColors.Warn.copy(alpha = 0.10f),
        border = BorderStroke(1.dp, ownwardColors.Warn.copy(alpha = 0.45f)),
        modifier = Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 4.dp),
    ) {
        Column(Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
            Text(
                if (paused) tr("后台 AI 已暂停", "Background AI paused") else tr("后台 AI 暂时不可用", "Background AI temporarily unavailable"),
                style = MaterialTheme.typography.labelLarge,
                fontWeight = FontWeight.SemiBold,
                color = ownwardColors.Warn,
            )
            if (incident.reason.isNotBlank()) {
                Text(incident.reason, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurface)
            }
            if (paused) {
                Text(
                    tr("先处理暂停原因并在工作台恢复后台 AI 后，即可继续派发新任务。", "Resolve the issue above and resume background AI in the workbench to continue dispatching."),
                    style = MaterialTheme.typography.labelSmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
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
                if (card != null) StatusLine(dispatchCardStatus(card))
                Text(card?.let(::workHeadline) ?: d.taskId, style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 1, overflow = TextOverflow.Ellipsis)
            }
            Text("›", color = MaterialTheme.colorScheme.onSurfaceVariant)
        }
    }
}

@Composable
private fun AssistantTurnControlsSection(
    state: AssistantState?,
    controls: List<AssistantTurnControl>,
    stoppingTargets: Set<String>,
    busyTargets: Set<String>,
    onStop: (String) -> Unit,
    onWithdraw: (String) -> Unit,
    onResolve: (String) -> Unit,
) {
    var nowMs by remember { mutableStateOf(System.currentTimeMillis()) }
    LaunchedEffect(controls.isNotEmpty()) {
        while (true) {
            nowMs = System.currentTimeMillis()
            delay(1000)
        }
    }
    Column(
        Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 4.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        controls.forEach { ctrl ->
            var stepsOpen by remember(ctrl.active?.commandId) { mutableStateOf(false) }
            Surface(
                shape = RoundedCornerShape(14.dp),
                color = ownwardColors.Surface1,
                border = BorderStroke(1.dp, MaterialTheme.colorScheme.primary.copy(alpha = 0.4f)),
                modifier = Modifier.fillMaxWidth(),
            ) {
                Column(Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    ctrl.active?.let { active ->
                        val stopping = active.commandId in stoppingTargets
                        val head = activeTurnHeadline(active, stopping)
                        val meta = activeTurnMeta(active, nowMs)
                        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            ThinkingDots()
                            Column(Modifier.weight(1f)) {
                                Text(head.title, style = MaterialTheme.typography.bodySmall, fontWeight = FontWeight.SemiBold, maxLines = 1, overflow = TextOverflow.Ellipsis)
                                if (!head.detail.isNullOrBlank()) {
                                    Text(head.detail, style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 1, overflow = TextOverflow.Ellipsis)
                                }
                            }
                            if (active.commandId.isNotEmpty()) {
                                TextButton(
                                    enabled = !stopping && active.commandId !in busyTargets,
                                    onClick = { onStop(active.commandId) },
                                    contentPadding = PaddingValues(horizontal = 8.dp, vertical = 0.dp),
                                ) {
                                    Text(if (stopping) tr("停止中…", "Stopping…") else tr("停止", "Stop"), style = MaterialTheme.typography.labelSmall, color = ownwardColors.Danger)
                                }
                            }
                        }
                        val metaParts = listOf(meta.elapsed, meta.steps, meta.errors, meta.heartbeat, meta.context).filter { it.isNotEmpty() }
                        if (metaParts.isNotEmpty()) {
                            Text(
                                metaParts.joinToString(" · "),
                                style = MaterialTheme.typography.labelSmall,
                                color = if (meta.heartbeatQuiet) ownwardColors.Warn else MaterialTheme.colorScheme.onSurfaceVariant,
                                maxLines = 2,
                                overflow = TextOverflow.Ellipsis,
                            )
                        }
                        active.progressText?.let { progress ->
                            Text(
                                progress,
                                style = MaterialTheme.typography.bodySmall,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                                maxLines = 3,
                                overflow = TextOverflow.Ellipsis,
                            )
                        }
                        if (active.recentSteps.isNotEmpty()) {
                            TextButton(
                                onClick = { stepsOpen = !stepsOpen },
                                contentPadding = PaddingValues(horizontal = 4.dp, vertical = 0.dp),
                            ) {
                                Text(
                                    if (stepsOpen) tr("收起轨迹", "Hide steps") else tr("展开轨迹 (${active.recentSteps.size} 步)", "Show steps (${active.recentSteps.size})"),
                                    style = MaterialTheme.typography.labelSmall,
                                )
                            }
                            if (stepsOpen) {
                                Column(verticalArrangement = Arrangement.spacedBy(3.dp), modifier = Modifier.padding(start = 6.dp)) {
                                    active.recentSteps.takeLast(8).forEach { stp ->
                                        val line = listOf(stepRowVerb(stp), stp.detail.orEmpty()).filter { it.isNotEmpty() }.joinToString(" · ")
                                        Text(
                                            (if (stp.error) "✕ " else "• ") + line,
                                            style = MaterialTheme.typography.labelSmall,
                                            color = if (stp.error) ownwardColors.Danger else MaterialTheme.colorScheme.onSurfaceVariant,
                                            maxLines = 1,
                                            overflow = TextOverflow.Ellipsis,
                                        )
                                    }
                                }
                            }
                        }
                    }
                    if (ctrl.active != null && ctrl.queued.isNotEmpty() && state?.breaker == null && ctrl.stalled == null) {
                        Text(tr("本轮结束后自动依次处理", "Processed in order after this turn"),
                            style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                    }
                    ctrl.queued.forEach { q ->
                        val message = state?.messages?.firstOrNull { it.id == q.messageId && it.role == "user" }
                        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            Column(Modifier.weight(1f)) {
                                Text(queuedTurnLabel(message?.ts, nowMs), style = MaterialTheme.typography.bodySmall)
                                message?.text?.trim()?.takeIf { it.isNotEmpty() }?.let { preview ->
                                    Text(preview.take(80), style = MaterialTheme.typography.labelSmall,
                                        color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 1, overflow = TextOverflow.Ellipsis)
                                }
                            }
                            if (q.queueId.isNotEmpty()) {
                                TextButton(
                                    enabled = q.queueId !in busyTargets,
                                    onClick = { onWithdraw(q.queueId) },
                                    contentPadding = PaddingValues(horizontal = 8.dp, vertical = 0.dp),
                                ) { Text(tr("撤回", "Withdraw"), style = MaterialTheme.typography.labelSmall) }
                            }
                        }
                    }
                    ctrl.stalled?.let { stalled ->
                        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            Text(
                                tr("上一轮长时间无响应，可手动结束等待", "Previous turn stalled; you can resolve it manually"),
                                style = MaterialTheme.typography.labelSmall,
                                color = ownwardColors.Warn,
                                modifier = Modifier.weight(1f),
                            )
                            if (stalled.commandId.isNotEmpty()) {
                                TextButton(
                                    enabled = stalled.commandId !in busyTargets,
                                    onClick = { onResolve(stalled.commandId) },
                                    contentPadding = PaddingValues(horizontal = 8.dp, vertical = 0.dp),
                                ) { Text(tr("结束等待", "Resolve"), style = MaterialTheme.typography.labelSmall, color = ownwardColors.Warn) }
                            }
                        }
                    }
                }
            }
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
            MessageBody(m.text, line = ShareLine(m.id, false, m.text), capture = !f.folded || open,
                source = m.quoteSource(), sentQuote = m.quote) { MarkdownText(if (f.folded && !open) f.short else m.text) }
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
