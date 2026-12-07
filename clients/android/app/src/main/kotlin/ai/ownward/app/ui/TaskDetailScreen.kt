package ai.ownward.app.ui

import ai.ownward.app.data.AgentState
import ai.ownward.app.data.ApiException
import ai.ownward.app.data.AssistantUpload
import ai.ownward.app.data.Decision
import ai.ownward.app.data.DevMessagesResult
import ai.ownward.app.data.DevMsg
import ai.ownward.app.data.ImageEncoder
import ai.ownward.app.data.OutImage
import ai.ownward.app.data.OwnwardClient
import ai.ownward.app.data.PendingPerm
import ai.ownward.app.data.ProviderUsage
import ai.ownward.app.data.ProvidersUsage
import ai.ownward.app.data.ReadUploadResult
import ai.ownward.app.data.UploadLimits
import ai.ownward.app.data.UploadReader
import ai.ownward.app.data.WorkItemDetailLite
import ai.ownward.app.ui.theme.ownwardColors
import android.net.Uri
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.PickVisualMediaRequest
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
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
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.filled.ArrowDownward
import androidx.compose.material.icons.filled.Check
import androidx.compose.material.icons.filled.Info
import androidx.compose.material.icons.filled.Layers
import androidx.compose.material.icons.filled.Warning
import androidx.compose.material3.CenterAlignedTopAppBar
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Scaffold
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBarDefaults
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch
import java.util.UUID

/** 会话详情每次向服务端要最后多少条；「加载更早」每次再多要这么多 */
private const val MSG_PAGE = 400

/** 主流扁平化渲染项（只含输入/输出 + 每段轻入口，不含中间思考/工具刷屏） */
private sealed class StreamRow(val key: String) {
    data class Message(
        val msgKey: String,
        val msg: DevMsg,
        val localIdx: Int,
        val seg: Segment,
        val isFailure: Boolean,
    ) : StreamRow(msgKey)

    data class ProcEntry(
        val segKey: String,
        val seg: Segment,
        val turnStart: Int,
        val summary: SegmentSummary,
    ) : StreamRow(segKey)
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun TaskDetailScreen(
    client: OwnwardClient,
    taskId: String,
    onBack: () -> Unit,
    onOpenTask: (String) -> Unit = {},
    threadIndex: Int? = null,
    initialView: String? = null,
    focusRequestId: String? = null,
    approvalCenter: ApprovalCenter? = null,
) {
    // 进程内缓存热启动：重进会话首帧秒出，不闪白屏
    val cached = remember(taskId) { SessionSnapshotCache.get(taskId) }
    var state by remember(taskId) { mutableStateOf(cached?.state) }
    var detail by remember(taskId) { mutableStateOf(cached?.detail) }
    var etag by remember(taskId) { mutableStateOf(cached?.etag) }
    var msgTail by remember(taskId) { mutableIntStateOf(cached?.tail ?: MSG_PAGE) }

    var timezone by remember { mutableStateOf<String?>(null) }
    var allowFullAccess by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    var phases by remember(taskId) { mutableStateOf(mapOf<String, CardPhase>()) }
    var localSignoffs by remember(taskId) { mutableStateOf<List<Decision>>(emptyList()) }
    var usage by remember { mutableStateOf<ProvidersUsage?>(null) }
    var usageAt by remember { mutableStateOf(0L) }

    // 统一抽屉（过程 / 改动 / 任务）+ 引擎三元组面板
    var sheetTab by remember(taskId) { mutableStateOf<SessionSheetTab?>(if (initialView == "process") SessionSheetTab.PROCESS else null) }
    var sheetTurnStart by remember(taskId) { mutableStateOf<Int?>(null) }
    var showEngineSheet by remember { mutableStateOf(false) }

    // 输入与附件（支持图片 + 文件，对齐主助手页）
    var input by remember(taskId) { mutableStateOf("") }
    var pendingImages by remember(taskId) { mutableStateOf<List<Pair<Uri, OutImage>>>(emptyList()) }
    var pendingUploads by remember(taskId) { mutableStateOf<List<AssistantUpload>>(emptyList()) }
    var uploadScope by remember(taskId) { mutableStateOf<String?>(null) }
    var uploadingCount by remember(taskId) { mutableIntStateOf(0) }
    var sending by remember { mutableStateOf(false) }
    var optimisticSends by remember(taskId) { mutableStateOf<List<OptimisticSend>>(emptyList()) }

    // 底部请求坞：多条审批时允许切看，深链 focusRequestId 优先置顶
    var activePendingId by remember(taskId, focusRequestId) { mutableStateOf(focusRequestId) }

    // 线程定位
    var focusOrd by remember(taskId, threadIndex) { mutableStateOf<Int?>(null) }
    var focusDone by remember(taskId, threadIndex) { mutableStateOf(threadIndex == null) }

    val scope = rememberCoroutineScope()
    val context = androidx.compose.ui.platform.LocalContext.current
    val listState = rememberLazyListState()
    val snackbar = remember { SnackbarHostState() }

    val cardId = itemCardId(taskId, threadIndex)

    // 分段与扁平化主流：只在消息 / 状态变化时算一次，绝不在 LazyColumn item 里重算
    val running = state?.turn == "running"
    val pendingList = remember(state?.pending, approvalCenter?.items, localSignoffs, taskId) {
        mergeTaskPending(state?.pending.orEmpty(), (approvalCenter?.items.orEmpty()) + localSignoffs, taskId)
    }
    val segs = remember(state?.messages, running, pendingList.size) {
        val msgs = state?.messages.orEmpty()
        val paused = running && (pendingList.isNotEmpty() || bgWaiting(msgs, state?.turn))
        splitConversation(msgs, running = running, paused = paused)
    }
    val dockHandlingQuestion = running && pendingList.any { it.kind == "question" || it.toolName == "AskUserQuestion" }
    val streamRows = remember(segs, state?.messages, state?.omitted, dockHandlingQuestion) {
        val msgs = state?.messages.orEmpty()
        val omitted = state?.omitted ?: 0
        buildList {
            segs.forEachIndexed { segIdx, seg ->
                val turnStart = seg.start + omitted
                val visibleMain = if (dockHandlingQuestion && segIdx == segs.lastIndex) {
                    seg.main.filterIndexed { idx, msgIdx ->
                        !(idx == seg.main.lastIndex && msgs.getOrNull(msgIdx)?.let(::isAskToolMsg) == true)
                    }
                } else seg.main

                visibleMain.forEach { msgIdx ->
                    val m = msgs.getOrNull(msgIdx) ?: return@forEach
                    val fail = m.role == "system" && isFailureSystemMsgSplit(m)
                    add(StreamRow.Message("m-${msgIdx + omitted}", m, msgIdx, seg, fail))
                }
                if (!seg.running && seg.process.isNotEmpty()) {
                    add(StreamRow.ProcEntry("p-$turnStart", seg, turnStart, segmentSummary(seg, msgs)))
                }
            }
        }
    }
    val recentErrors = remember(segs) { latestErrors(segs) }

    suspend fun refreshSignoffs() {
        runCatching { client.decisions("pending", taskId = taskId) }.onSuccess { list ->
            localSignoffs = list.filter { it.state == "pending" && it.kind == "signoff" }
        }
    }

    fun applyDecisionEvent(data: String) {
        val d = runCatching { ai.ownward.app.data.AppJson.decodeFromString<Decision>(data) }.getOrNull() ?: return
        if (d.id.isEmpty()) return
        if (d.state == "pending" && d.kind == "signoff" && (d.taskId == taskId || d.sessionId == taskId)) {
            localSignoffs = localSignoffs.filterNot { it.id == d.id } + d
        } else {
            localSignoffs = localSignoffs.filterNot { it.id == d.id }
        }
    }

    LaunchedEffect(Unit) {
        runCatching { client.state() }.onSuccess { allowFullAccess = it.allowFullAccess; timezone = it.timezone }
    }
    LaunchedEffect(taskId) {
        refreshSignoffs()
    }

    suspend fun refreshDetail() {
        try {
            val d = client.workItemDetail(cardId)
            if (d != detail) {
                detail = d
                SessionSnapshotCache.put(taskId, state, d, etag, msgTail)
            }
            if (threadIndex != null && !focusDone && focusOrd == null) {
                focusOrd = d.thread?.fromOrd
                if (focusOrd == null) focusDone = true
            }
        } catch (e: Exception) {
            if (e is CancellationException) throw e
            if (threadIndex != null && focusOrd == null) focusDone = true
        }
    }

    suspend fun refresh(force: Boolean = false) {
        try {
            val reqEtag = if (force) null else etag
            when (val res = client.devMessagesIfChanged(taskId, tail = msgTail, etag = reqEtag)) {
                DevMessagesResult.NotModified -> {
                    error = null
                }
                is DevMessagesResult.Updated -> {
                    val next = res.state
                    etag = res.etag
                    if (next != state) {
                        state = next
                        optimisticSends = reconcileOptimistic(optimisticSends, next.messages, next.queued, next.omitted)
                    }
                    SessionSnapshotCache.put(taskId, next, detail, res.etag, msgTail)
                    error = null
                }
            }
        } catch (e: Exception) {
            if (e is CancellationException) throw e
            error = e.message
        }
        if (System.currentTimeMillis() - usageAt >= 60_000L) {
            usageAt = System.currentTimeMillis()
            runCatching { client.usage() }.onSuccess { usage = it }
        }
    }

    Poller(key = "item-$cardId") {
        refreshDetail()
        if (state?.turn == "running") 10_000L else 30_000L
    }

    Poller(key = "task-$taskId") {
        refresh()
        if (state?.turn == "running") 2500L else 8000L
    }

    LaunchedEffect(taskId) {
        while (true) {
            try {
                client.events().collect { (ev, data) ->
                    if (ev == "decision" && decisionConcerns(data, taskId)) {
                        applyDecisionEvent(data)
                        refresh(force = true)
                    }
                    if (ev == "work") {
                        val card = runCatching { ai.ownward.app.data.AppJson.decodeFromString<ai.ownward.app.data.WorkItemsPayload>(data) }
                            .getOrNull()?.items?.firstOrNull { it.id == cardId }
                        val cur = detail?.card
                        if (card != null && (cur == null || card.lastAt != cur.lastAt || card.column != cur.column || card.pending != cur.pending || card.collaboration != cur.collaboration)) {
                            refreshDetail()
                        }
                    }
                }
            } catch (e: Exception) {
                if (e is CancellationException) throw e
            }
            kotlinx.coroutines.delay(3000)
        }
    }

    // 滚动状态：不抢手势，只在贴近底部且未在手动拖动时温和跟随
    val isNearBottom by remember {
        derivedStateOf {
            listState.firstVisibleItemIndex == 0 && listState.firstVisibleItemScrollOffset < 120
        }
    }
    val streamVersion = (state?.omitted ?: 0) + (state?.messages?.size ?: 0) + optimisticSends.size
    LaunchedEffect(streamVersion, state?.partial?.length ?: 0, running) {
        if (focusDone && isNearBottom && !listState.isScrollInProgress) {
            listState.scrollToItem(0)
        }
    }

    // 线程卡定位：滚到对应那一段的首条消息
    LaunchedEffect(focusOrd, streamRows, state?.omitted) {
        val ord = focusOrd ?: return@LaunchedEffect
        if (focusDone) return@LaunchedEffect
        val s = state ?: return@LaunchedEffect
        if (ord < s.omitted) {
            msgTail = s.omitted + s.messages.size - ord + 20
            etag = null
            refresh(force = true)
            return@LaunchedEffect
        }
        val targetIdx = streamRows.indexOfFirst { row ->
            row is StreamRow.Message && row.localIdx + s.omitted >= ord
        }
        if (targetIdx >= 0) {
            val tailExtra = optimisticSends.size + (if (running) 1 else 0)
            listState.scrollToItem(tailExtra + streamRows.size - 1 - targetIdx)
        }
        focusDone = true
    }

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

    fun removeUpload(name: String) {
        val sc = uploadScope ?: return
        scope.launch {
            runCatching { client.removeUpload(sc, name) }
                .onSuccess { pendingUploads = pendingUploads.filterNot { it.name == name } }
                .onFailure { snackbar.showSnackbar(it.message ?: tr("移除失败", "Failed to remove")) }
        }
    }

    fun sendPayload(
        text: String,
        images: List<OutImage>,
        draftUploadScope: String?,
        fileNames: List<String>,
        retryOptId: String? = null,
    ) {
        if (text.isBlank() && images.isEmpty() && fileNames.isEmpty()) return
        val cmid = retryOptId ?: "m-${UUID.randomUUID()}"
        val baseUsers = (state?.omitted ?: 0) + (state?.messages?.count { it.role == "user" } ?: 0)
        val opt = OptimisticSend(
            id = cmid,
            text = text,
            imageCount = images.size,
            fileNames = fileNames,
            baseUserCount = baseUsers,
        )
        optimisticSends = optimisticSends.filterNot { it.id == cmid } + opt
        sending = true
        scope.launch {
            runCatching { listState.animateScrollToItem(0) }
            try {
                client.devSend(
                    id = taskId,
                    text = text,
                    images = images,
                    uploadScope = draftUploadScope,
                    clientMutationId = cmid,
                )
                etag = null
                refresh(force = true)
            } catch (e: Exception) {
                if (e is CancellationException) throw e
                val msg = e.message ?: tr("发送失败", "Send failed")
                optimisticSends = optimisticSends.map { if (it.id == cmid) it.copy(failedError = msg) else it }
                snackbar.showSnackbar(msg)
            } finally {
                sending = false
            }
        }
    }

    fun sendFromComposer() {
        val text = input.trim()
        val images = pendingImages.map { it.second }
        val files = pendingUploads.map { it.name }
        val sc = if (files.isNotEmpty()) uploadScope else null
        if (text.isBlank() && images.isEmpty() && files.isEmpty()) return
        // 乐观清空输入框，立刻响应手感
        input = ""
        pendingImages = emptyList()
        pendingUploads = emptyList()
        uploadScope = null
        sendPayload(text, images, sc, files)
    }

    fun submitDecision(perm: PendingPerm, choice: String, answer: String, remember: String) {
        val key = perm.requestId
        val cur = phases[key] ?: CardPhase.Idle
        val started = nextPhase(cur, CardEvent.Submit(choice))
        if (started === cur) return
        phases = phases + (key to started)
        scope.launch {
            val now = java.time.Instant.now().toString()
            val ev = try {
                val id = perm.decisionId?.takeIf { it.isNotEmpty() }
                    ?: throw IllegalStateException(tr("这条审批还没有就绪，稍后再试", "This approval isn't ready yet; try again shortly"))
                CardEvent.Ok(client.decide(id, decideBody(choice, answer, remember)).decision, now)
            } catch (e: ApiException) {
                CardEvent.Fail(e.code, e.errorCode, e.message ?: "", decisionFromErrorBody(e.body), now)
            } catch (e: Exception) {
                CardEvent.Fail(0, null, e.message ?: "", null, now)
            }
            val next = nextPhase(phases[key] ?: started, ev)
            phases = phases + (key to next)
            if (next is CardPhase.Settled) {
                perm.decisionId?.takeIf { it.isNotEmpty() }?.let { id ->
                    localSignoffs = localSignoffs.filterNot { it.id == id }
                    approvalCenter?.markSettled(id)
                }
            }
            etag = null
            refresh(force = true)
            refreshSignoffs()
        }
    }

    fun setMode(mode: String) {
        scope.launch {
            try {
                val r = client.setApprovalMode(taskId, mode)
                snackbar.showSnackbar(r.msg.ifBlank { tr("已切到「${modeLabel(mode)}」", "Switched to “${modeLabel(mode)}”") })
            } catch (e: Exception) {
                snackbar.showSnackbar(e.message ?: tr("切换失败", "Switch failed"))
            }
            etag = null
            refresh(force = true)
        }
    }

    fun setControl(action: String) {
        scope.launch {
            try {
                val r = client.devControl(taskId, action)
                if (!r.ok) snackbar.showSnackbar(r.msg)
            } catch (e: Exception) {
                snackbar.showSnackbar(e.message ?: tr("操作失败", "Action failed"))
            }
            etag = null
            refresh(force = true)
        }
    }

    var markingSeen by remember { mutableStateOf(false) }
    fun markSeen() {
        val card = detail?.card ?: return
        if (card.seen || markingSeen) return
        markingSeen = true
        scope.launch {
            try {
                client.workItemsSeen(listOf(card.id))
                snackbar.showSnackbar(tr("已标为已读", "Marked as read"))
            } catch (e: ApiException) {
                if (e.errorCode == "WORK_ITEM_GONE") snackbar.showSnackbar(tr("已标为已读", "Marked as read"))
                else snackbar.showSnackbar(e.message ?: tr("标记失败", "Failed to mark read"))
            } catch (e: Exception) {
                if (e is CancellationException) throw e
                snackbar.showSnackbar(e.message ?: tr("标记失败", "Failed to mark read"))
            } finally {
                markingSeen = false
            }
            refreshDetail()
        }
    }

    // 请求坞当前要展示的审批卡
    val dockPerm = remember(pendingList, activePendingId) {
        if (pendingList.isEmpty()) null
        else pendingList.firstOrNull { it.requestId == activePendingId } ?: pendingList.first()
    }

    Scaffold(
        containerColor = MaterialTheme.colorScheme.background,
        snackbarHost = { SnackbarHost(snackbar) },
        topBar = {
            // 单行精简顶栏 + 按需告警条（不再常驻 5 层头部与 3 分段页签）
            Column(Modifier.glassBar()) {
                CenterAlignedTopAppBar(
                    title = {
                        val card = detail?.card
                        val headTitle = card?.title?.ifBlank { null }
                            ?: detail?.ask?.lineSequence()?.firstOrNull()?.ifBlank { null }
                            ?: detail?.item?.title?.ifBlank { null }
                        val who = card?.let { whoName(it) }.orEmpty()
                        val engineShort = state?.let { s ->
                            listOfNotNull(
                                agentProvider(s),
                                s.model?.takeIf { it.isNotBlank() },
                            ).joinToString(" · ")
                        }.orEmpty()
                        val subtitle = listOf(who, engineShort).filter { it.isNotEmpty() }.joinToString(" · ")
                            .ifEmpty { taskId }

                        Row(
                            verticalAlignment = Alignment.CenterVertically,
                            modifier = Modifier.clickable(enabled = state != null) { showEngineSheet = true },
                        ) {
                            StatusDot(
                                when {
                                    state == null -> MaterialTheme.colorScheme.onSurfaceVariant
                                    pendingList.isNotEmpty() -> ownwardColors.Warn
                                    running -> ownwardColors.Success
                                    state!!.alive -> ownwardColors.Accent
                                    else -> MaterialTheme.colorScheme.onSurfaceVariant
                                },
                            )
                            Spacer(Modifier.width(8.dp))
                            Column {
                                Text(
                                    headTitle ?: when {
                                        running -> tr("运行中", "Running")
                                        state != null && state!!.control != "ownward" -> tr("只旁观", "Observing only")
                                        else -> tr("会话", "Session")
                                    },
                                    style = MaterialTheme.typography.titleSmall,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                )
                                Text(
                                    if (state != null) "$subtitle ▾" else subtitle,
                                    style = MaterialTheme.typography.labelSmall,
                                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                )
                            }
                        }
                    },
                    navigationIcon = {
                        IconButton(onClick = onBack) {
                            Icon(Icons.AutoMirrored.Filled.ArrowBack, tr("返回", "Back"))
                        }
                    },
                    actions = {
                        val quickCard = detail?.card
                        if (quickCard != null && canQuickMarkSeen(quickCard)) {
                            IconButton(enabled = !markingSeen, onClick = { markSeen() }) {
                                Icon(Icons.Filled.Check, tr("标为已读", "Mark as read"), tint = ownwardColors.Success)
                            }
                        }
                        IconButton(
                            onClick = {
                                sheetTurnStart = null
                                sheetTab = SessionSheetTab.PROCESS
                            },
                            enabled = state != null,
                        ) {
                            Box {
                                Icon(Icons.Filled.Layers, tr("过程与改动", "Process & Changes"))
                                if (recentErrors > 0) {
                                    Box(
                                        Modifier
                                            .size(8.dp)
                                            .background(ownwardColors.Danger, CircleShape)
                                            .align(Alignment.TopEnd),
                                    )
                                }
                            }
                        }
                        IconButton(
                            onClick = { sheetTab = SessionSheetTab.TASK },
                            enabled = state != null,
                        ) {
                            Icon(Icons.Filled.Info, tr("任务详情", "Task details"))
                        }
                    },
                    colors = TopAppBarDefaults.centerAlignedTopAppBarColors(containerColor = Color.Transparent),
                )
                if (state?.approvalMode == "all-access") {
                    Row(
                        Modifier
                            .fillMaxWidth()
                            .clickable { sheetTab = SessionSheetTab.TASK }
                            .background(ownwardColors.Danger.copy(alpha = 0.12f))
                            .padding(horizontal = 16.dp, vertical = 4.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Icon(Icons.Filled.Warning, null, tint = ownwardColors.Danger, modifier = Modifier.size(14.dp))
                        Spacer(Modifier.width(6.dp))
                        Text(
                            tr("当前为「全部放行」模式 · 点击调整审批档位", "Approval mode: Allow everything · Tap to change"),
                            style = MaterialTheme.typography.labelSmall,
                            color = ownwardColors.Danger,
                        )
                    }
                }
                if (running && state?.plan?.isNotEmpty() == true) {
                    PlanStrip(state!!.plan)
                }
                detail?.collaboration?.let { collab ->
                    CollaborationBar(
                        view = collab,
                        currentTaskId = taskId,
                        onOpenTask = onOpenTask,
                    )
                }
                if (state?.stale == true) {
                    Text(
                        tr(
                            "⚠ 数据可能过期（Runner 不可达${state?.errorCode?.let { "：$it" } ?: ""}）",
                            "⚠ Data may be stale (runner unreachable${state?.errorCode?.let { ": $it" } ?: ""})",
                        ),
                        style = MaterialTheme.typography.labelSmall,
                        color = MaterialTheme.colorScheme.error,
                        modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 2.dp),
                    )
                }
                ErrorBanner(error)
            }
        },
        bottomBar = {
            if (dockPerm != null) {
                // 请求坞：待批准/提问常驻底部，不再混在滚动流里找不见
                Column(
                    Modifier
                        .fillMaxWidth()
                        .glassBar()
                        .navigationBarsPadding()
                        .padding(top = 6.dp, bottom = 6.dp),
                ) {
                    if (pendingList.size > 1) {
                        val curIdx = pendingList.indexOfFirst { it.requestId == dockPerm.requestId }.coerceAtLeast(0)
                        Row(
                            Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 2.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Text(
                                tr("待处理请求 ${curIdx + 1} / ${pendingList.size}", "Pending request ${curIdx + 1} / ${pendingList.size}"),
                                style = MaterialTheme.typography.labelSmall,
                                color = ownwardColors.Warn,
                                fontWeight = FontWeight.SemiBold,
                                modifier = Modifier.weight(1f),
                            )
                            TextButton(
                                onClick = {
                                    val nextIdx = (curIdx + 1) % pendingList.size
                                    activePendingId = pendingList[nextIdx].requestId
                                },
                                contentPadding = PaddingValues(horizontal = 8.dp, vertical = 0.dp),
                            ) { Text(tr("下一条 ›", "Next ›"), style = MaterialTheme.typography.labelSmall) }
                        }
                    }
                    Box(Modifier.heightIn(max = 360.dp).verticalScroll(rememberScrollState())) {
                        DecisionCard(
                            perm = dockPerm,
                            phase = phases[dockPerm.requestId] ?: CardPhase.Idle,
                        ) { choice, answer, remember ->
                            submitDecision(dockPerm, choice, answer, remember)
                        }
                    }
                }
            } else {
                OwnwardComposer(
                    input = input,
                    onInput = { input = it },
                    pendingImages = pendingImages,
                    onRemoveImage = { uri -> pendingImages = pendingImages.filterNot { it.first == uri } },
                    onPickImages = {
                        photoPicker.launch(PickVisualMediaRequest(ActivityResultContracts.PickVisualMedia.ImageOnly))
                    },
                    pendingUploads = pendingUploads,
                    uploadingCount = uploadingCount,
                    onRemoveUpload = ::removeUpload,
                    onPickFiles = { filePicker.launch(arrayOf("*/*")) },
                    canSend = !sending && state?.control == "ownward" && state?.operability != "read-only",
                    busy = sending,
                    running = running,
                    queued = state?.queued.orEmpty(),
                    onCancelQueued = { q ->
                        scope.launch {
                            val failure = runCatching { client.devQueueRemove(taskId, q.id) }.exceptionOrNull()
                            etag = null
                            refresh(force = true)
                            if (failure != null) snackbar.showSnackbar(failure.message ?: tr("撤回失败", "Withdraw failed"))
                        }
                    },
                    controlHint = when {
                        state?.operability == "read-only" -> tr("会话已归档（只读）", "Session archived (read-only)")
                        state?.control == "observing" -> tr("只旁观：输入权已释放", "Observing only: input released")
                        state?.control == "external" -> tr("输入权在桌面终端（由其他端驱动）", "Input is held by the desktop terminal (driven elsewhere)")
                        else -> null
                    },
                    controlAction = if (state?.control == "observing" && state?.operability != "read-only") {
                        tr("接管输入", "Take over input") to { setControl("take") }
                    } else null,
                    commands = if (state?.backend == "claude") state?.commands.orEmpty() else null,
                    onSend = ::sendFromComposer,
                    onInterrupt = {
                        scope.launch {
                            runCatching { client.devInterrupt(taskId) }.onFailure { snackbar.showSnackbar(it.message ?: tr("中断失败", "Interrupt failed")) }
                            etag = null
                            refresh(force = true)
                        }
                    },
                )
            }
        },
    ) { padding ->
        val allMsgs = state?.messages.orEmpty()
        val omitted = state?.omitted ?: 0
        val readOnlyAsk = state?.control != "ownward" || state?.operability == "read-only" || dockHandlingQuestion

        Box(Modifier.fillMaxSize()) {
            LazyColumn(
                state = listState,
                reverseLayout = true,
                verticalArrangement = Arrangement.Top,
                modifier = Modifier.fillMaxSize().hazeContent(),
                contentPadding = PaddingValues(
                    top = padding.calculateTopPadding() + 8.dp,
                    bottom = padding.calculateBottomPadding() + 12.dp,
                ),
            ) {
                // 1) 乐观发送中的本地消息（reverseLayout：最新在最底）
                items(optimisticSends.size, key = { "opt-${optimisticSends[optimisticSends.size - 1 - it].id}" }) { i ->
                    val opt = optimisticSends[optimisticSends.size - 1 - i]
                    OptimisticUserRow(
                        opt = opt,
                        onRetry = {
                            sendPayload(opt.text, emptyList(), null, opt.fileNames, retryOptId = opt.id)
                        },
                        onDiscard = { optimisticSends = optimisticSends.filterNot { it.id == opt.id } },
                    )
                }

                // 2) 实时状态条 + 流式 partial
                if (running) {
                    item(key = "live-tail") {
                        val lastSeg = segs.lastOrNull()
                        val lastProc = lastSeg?.process?.lastOrNull()?.let { allMsgs.getOrNull(it) }
                        val nowText = liveNowDoing(state?.plan.orEmpty(), lastProc)
                        val partial = state?.partial.orEmpty().trim()
                        val bgWait = bgWaiting(allMsgs, state?.turn)
                        LiveEntryCard(
                            tools = lastSeg?.tools ?: 0,
                            errors = lastSeg?.errors ?: 0,
                            waiting = pendingList.isNotEmpty(),
                            bgWaiting = bgWait,
                            nowDoing = nowText,
                            partial = partial,
                            onOpenProcess = {
                                sheetTurnStart = null
                                sheetTab = SessionSheetTab.PROCESS
                            },
                        )
                    }
                }

                // 3) 干净的主对话流（每段的输入/输出 + 轻量「过程 ›」入口）
                items(streamRows.size, key = { streamRows[streamRows.size - 1 - it].key }) { i ->
                    when (val row = streamRows[streamRows.size - 1 - i]) {
                        is StreamRow.ProcEntry -> {
                            ProcEntryRow(
                                summary = row.summary,
                                onClick = {
                                    sheetTurnStart = row.turnStart
                                    sheetTab = SessionSheetTab.PROCESS
                                },
                            )
                        }
                        is StreamRow.Message -> {
                            if (row.isFailure) {
                                val userAsk = row.seg.main.mapNotNull { allMsgs.getOrNull(it) }
                                    .firstOrNull { it.role == "user" }?.text?.trim().orEmpty()
                                FailureMessageCard(
                                    text = row.msg.text,
                                    onRetry = if (userAsk.isNotEmpty() && state?.control == "ownward" && state?.operability != "read-only") {
                                        { sendPayload(userAsk, emptyList(), null, emptyList()) }
                                    } else null,
                                )
                            } else if (row.msg.role == "system" && (row.msg.name == "handoff" || row.msg.name == "fork")) {
                                DividerSystemRow(
                                    row.msg.text.ifBlank {
                                        if (row.msg.name == "fork") tr("已从原会话分叉", "Forked from previous session")
                                        else tr("已切换引擎，旧会话历史保留", "Engine switched, history preserved")
                                    },
                                )
                            } else if (row.msg.role == "system" && (row.msg.name == "warning" || row.msg.name == "role-dirty")) {
                                WarningSystemCard(row.msg.text)
                            } else {
                                DevMessageRow(
                                    msg = row.msg,
                                    client = client,
                                    allMsgs = allMsgs,
                                    msgIndex = row.localIdx,
                                    readOnlyAsk = readOnlyAsk,
                                    onSubmitAsk = if (readOnlyAsk) null else { text ->
                                        try {
                                            client.devSend(taskId, text, emptyList())
                                            etag = null
                                            refresh(force = true)
                                            true
                                        } catch (e: Exception) {
                                            if (e is CancellationException) throw e
                                            snackbar.showSnackbar(e.message ?: tr("提交失败", "Submit failed"))
                                            false
                                        }
                                    },
                                )
                            }
                        }
                    }
                }

                // 4) 加载更早 / 首次加载占位
                if (omitted > 0) {
                    item(key = "earlier") {
                        Box(Modifier.fillMaxWidth().padding(vertical = 8.dp), contentAlignment = Alignment.Center) {
                            TextButton(onClick = {
                                msgTail += MSG_PAGE
                                etag = null
                                scope.launch { refresh(force = true) }
                            }) {
                                Text(tr("加载更早的 $omitted 条", "Load $omitted earlier"), style = MaterialTheme.typography.bodySmall)
                            }
                        }
                    }
                } else if (state == null) {
                    item(key = "initial-loading") {
                        Box(Modifier.fillMaxWidth().padding(40.dp), contentAlignment = Alignment.Center) {
                            CircularProgressIndicator(Modifier.size(24.dp), strokeWidth = 2.dp)
                        }
                    }
                } else if (streamRows.isEmpty() && optimisticSends.isEmpty() && !running) {
                    item(key = "empty-chat") {
                        Text(
                            tr("这件事还没有对话", "No messages yet"),
                            style = MaterialTheme.typography.bodyMedium,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                            modifier = Modifier.fillMaxWidth().padding(32.dp),
                        )
                    }
                }
            }

            // 悬浮「↓ 最新」胶囊：上翻阅读历史时轻轻出现，点一下回到最新
            AnimatedVisibility(
                visible = !isNearBottom,
                enter = fadeIn(),
                exit = fadeOut(),
                modifier = Modifier
                    .align(Alignment.BottomEnd)
                    .padding(end = 16.dp, bottom = padding.calculateBottomPadding() + 12.dp),
            ) {
                Surface(
                    onClick = { scope.launch { listState.animateScrollToItem(0) } },
                    shape = CircleShape,
                    color = ownwardColors.Surface2,
                    border = BorderStroke(1.dp, ownwardColors.OutlineFaint),
                    shadowElevation = 3.dp,
                ) {
                    Row(
                        Modifier.padding(horizontal = 12.dp, vertical = 8.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(4.dp),
                    ) {
                        Icon(Icons.Filled.ArrowDownward, tr("回到最新", "Jump to latest"), modifier = Modifier.size(16.dp), tint = ownwardColors.Text)
                        Text(tr("最新", "Latest"), style = MaterialTheme.typography.labelSmall, color = ownwardColors.Text)
                    }
                }
            }
        }
    }

    sheetTab?.let { activeTab ->
        SessionDrawerSheet(
            client = client,
            taskId = taskId,
            state = state,
            detail = detail,
            segs = segs,
            usage = usage,
            allowFullAccess = allowFullAccess,
            timezone = timezone,
            initialTab = activeTab,
            initialTurnStart = sheetTurnStart,
            onDismiss = { sheetTab = null },
            onOpenEngineSheet = { showEngineSheet = true },
            onSetMode = ::setMode,
            onSetControl = ::setControl,
            onQuoteIntoComposer = { quote ->
                input = if (input.isEmpty() || input.endsWith("\n")) input + quote else "$input\n$quote"
            },
            onSnackbar = { msg -> scope.launch { snackbar.showSnackbar(msg) } },
        )
    }

    val currentEngineState = state
    if (showEngineSheet && currentEngineState != null) {
        EngineTupleSheet(
            client = client,
            mode = EngineSheetMode.Session(
                taskId = taskId,
                state = currentEngineState,
                onApplied = {
                    etag = null
                    scope.launch { refresh(force = true) }
                },
            ),
            onDismiss = { showEngineSheet = false },
        )
    }
}

/* ---------------- 主流专用行组件 ---------------- */

@Composable
private fun ProcEntryRow(summary: SegmentSummary, onClick: () -> Unit) {
    val parts = buildList {
        if (summary.tools > 0) add(tr("${summary.tools} 步", "${summary.tools} steps"))
        else if (summary.thinking > 0) add(tr("思考 ${summary.thinking} 次", "${summary.thinking} thoughts"))
        if (summary.edits > 0) add(tr("改 ${summary.edits} 个文件", "${summary.edits} files"))
        val dur = durationText(summary.durationMs)
        if (dur.isNotEmpty()) add(dur)
    }.ifEmpty { listOf(tr("过程 ${summary.processCount} 条", "${summary.processCount} events")) }

    Surface(
        onClick = onClick,
        shape = RoundedCornerShape(10.dp),
        color = ownwardColors.Surface2.copy(alpha = 0.7f),
        border = BorderStroke(1.dp, if (summary.errors > 0) ownwardColors.Danger.copy(alpha = 0.35f) else ownwardColors.OutlineFaint),
        modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 4.dp),
    ) {
        Row(
            Modifier.padding(horizontal = 12.dp, vertical = 7.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Text(
                parts.joinToString(" · "),
                style = MaterialTheme.typography.labelSmall,
                fontFamily = FontFamily.Monospace,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f),
            )
            if (summary.errors > 0) {
                Spacer(Modifier.width(8.dp))
                Text(
                    tr("⚠ ${summary.errors} 出错", "⚠ ${summary.errors} errors"),
                    style = MaterialTheme.typography.labelSmall,
                    color = ownwardColors.Danger,
                    fontWeight = FontWeight.SemiBold,
                )
            }
            Spacer(Modifier.width(8.dp))
            Text(
                tr("过程 ›", "Process ›"),
                style = MaterialTheme.typography.labelSmall,
                color = ownwardColors.Accent,
                fontWeight = FontWeight.Medium,
            )
        }
    }
}

@Composable
private fun LiveEntryCard(
    tools: Int,
    errors: Int,
    waiting: Boolean,
    bgWaiting: Boolean,
    nowDoing: String,
    partial: String,
    onOpenProcess: () -> Unit,
) {
    Column(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 6.dp)) {
        Surface(
            onClick = onOpenProcess,
            shape = RoundedCornerShape(12.dp),
            color = if (waiting) ownwardColors.Warn.copy(alpha = 0.12f) else ownwardColors.Surface2,
            border = BorderStroke(1.dp, if (waiting) ownwardColors.Warn.copy(alpha = 0.35f) else ownwardColors.OutlineFaint),
            modifier = Modifier.fillMaxWidth(),
        ) {
            Row(
                Modifier.padding(horizontal = 12.dp, vertical = 9.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                if (!waiting) ThinkingDots() else StatusDot(ownwardColors.Warn)
                Spacer(Modifier.width(10.dp))
                val head = listOf(
                    if (tools > 0) tr("第 $tools 步", "Step $tools") else "",
                    when {
                        waiting -> tr("已暂停，等你处理", "Paused, waiting for you")
                        bgWaiting -> tr("等后台任务汇报", "Waiting for background task")
                        else -> tr("进行中", "Working")
                    },
                    nowDoing,
                ).filter { it.isNotEmpty() }.joinToString(" · ")
                Text(
                    head,
                    style = MaterialTheme.typography.labelSmall,
                    color = MaterialTheme.colorScheme.onSurface,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f),
                )
                if (errors > 0) {
                    Spacer(Modifier.width(6.dp))
                    Text(
                        tr("⚠ $errors", "⚠ $errors"),
                        style = MaterialTheme.typography.labelSmall,
                        color = ownwardColors.Danger,
                        fontWeight = FontWeight.SemiBold,
                    )
                }
                Spacer(Modifier.width(8.dp))
                Text(tr("过程 ›", "Process ›"), style = MaterialTheme.typography.labelSmall, color = ownwardColors.Accent)
            }
        }
        if (partial.isNotEmpty()) {
            Box(
                Modifier
                    .fillMaxWidth()
                    .then(copyOnLongPress { partial })
                    .padding(top = 8.dp),
            ) {
                MarkdownText(partial)
            }
        }
    }
}

@Composable
private fun OptimisticUserRow(
    opt: OptimisticSend,
    onRetry: () -> Unit,
    onDiscard: () -> Unit,
) {
    Column(
        Modifier.fillMaxWidth().padding(start = 56.dp, end = 16.dp, top = 8.dp, bottom = 6.dp),
        horizontalAlignment = Alignment.End,
    ) {
        Surface(
            shape = RoundedCornerShape(20.dp),
            color = ownwardColors.UserBubble.copy(alpha = if (opt.failedError != null) 0.9f else 0.72f),
            border = if (opt.failedError != null) BorderStroke(1.dp, ownwardColors.Danger) else null,
        ) {
            Column(Modifier.padding(horizontal = 14.dp, vertical = 10.dp)) {
                if (opt.text.isNotBlank()) {
                    Text(opt.text, style = MaterialTheme.typography.bodyLarge)
                }
                val extras = buildList {
                    if (opt.imageCount > 0) add(tr("${opt.imageCount} 张图片", "${opt.imageCount} photo(s)"))
                    if (opt.fileNames.isNotEmpty()) add(opt.fileNames.joinToString(", "))
                }
                if (extras.isNotEmpty()) {
                    Text(
                        extras.joinToString(" · "),
                        style = MaterialTheme.typography.labelSmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                        modifier = Modifier.padding(top = if (opt.text.isNotBlank()) 4.dp else 0.dp),
                    )
                }
            }
        }
        if (opt.failedError != null) {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
                modifier = Modifier.padding(top = 4.dp),
            ) {
                Text(opt.failedError, style = MaterialTheme.typography.labelSmall, color = ownwardColors.Danger, maxLines = 1, overflow = TextOverflow.Ellipsis)
                Text(tr("重试", "Retry"), style = MaterialTheme.typography.labelSmall, color = ownwardColors.Accent, modifier = Modifier.clickable(onClick = onRetry))
                Text(tr("取消", "Dismiss"), style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.clickable(onClick = onDiscard))
            }
        } else {
            Text(
                tr("发送中…", "Sending…"),
                style = MaterialTheme.typography.labelSmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                modifier = Modifier.padding(top = 3.dp, end = 4.dp),
            )
        }
    }
}

@Composable
private fun FailureMessageCard(text: String, onRetry: (() -> Unit)?) {
    Surface(
        shape = RoundedCornerShape(12.dp),
        color = ownwardColors.Danger.copy(alpha = 0.12f),
        border = BorderStroke(1.dp, ownwardColors.Danger.copy(alpha = 0.4f)),
        modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 6.dp).then(copyOnLongPress { text }),
    ) {
        Column(Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            Text(text, style = MaterialTheme.typography.bodySmall, color = ownwardColors.Danger)
            if (onRetry != null) {
                OutlinedButton(
                    onClick = onRetry,
                    contentPadding = PaddingValues(horizontal = 12.dp, vertical = 4.dp),
                ) { Text(tr("重试这一轮", "Retry this turn"), style = MaterialTheme.typography.labelSmall) }
            }
        }
    }
}

@Composable
private fun WarningSystemCard(text: String) {
    Surface(
        shape = RoundedCornerShape(10.dp),
        color = ownwardColors.Warn.copy(alpha = 0.12f),
        border = BorderStroke(1.dp, ownwardColors.Warn.copy(alpha = 0.35f)),
        modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 4.dp).then(copyOnLongPress { text }),
    ) {
        Text(text, style = MaterialTheme.typography.bodySmall, color = ownwardColors.Warn, modifier = Modifier.padding(horizontal = 12.dp, vertical = 8.dp))
    }
}

@Composable
private fun DividerSystemRow(text: String) {
    Row(
        Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 10.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Box(Modifier.weight(1f).height(1.dp).background(ownwardColors.OutlineFaint))
        Text(
            text,
            style = MaterialTheme.typography.labelSmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
            modifier = Modifier.padding(horizontal = 10.dp),
        )
        Box(Modifier.weight(1f).height(1.dp).background(ownwardColors.OutlineFaint))
    }
}

/* ---------------- 纯逻辑工具（保留供 HandoffTest / UsageLabelTest / EngineTupleSheet 复用） ---------------- */

fun needsUnknownHandoffConfirmation(error: Throwable): Boolean =
    error is ApiException && error.errorCode == "SESSION_HANDOFF_UNKNOWN_CONFIRM_REQUIRED"

fun handoffBlockReason(state: AgentState): String? = when {
    state.control != "ownward" -> tr("仅 ownward 持有输入权时可切换", "Only possible while ownward holds input")
    state.turn == "running" -> tr("当前轮次运行中，请等待结束或先中断", "A turn is running; wait for it or interrupt first")
    state.pending.isNotEmpty() -> tr("有待处理的审批，请先确认", "There are pending approvals; answer them first")
    state.queued.isNotEmpty() -> tr("有排队消息，请先等待发送或撤回", "There are queued messages; wait for them to send or withdraw them")
    state.operability == "read-only" -> tr("会话已归档，不能切换", "The session is archived and can't switch")
    else -> null
}

fun agentProvider(state: AgentState): String =
    state.providerId?.takeIf { it.isNotBlank() } ?: state.backend.ifBlank { "claude" }

/** 标题栏副标题：引擎 · 模型（及真实思考深度，未指定时不伪造「默认深度」） */
fun sessionIdentityLabel(state: AgentState): String {
    val effortSuffix = state.effort?.takeIf { it.isNotBlank() }?.let { " · $it" } ?: ""
    return tr(
        "${agentProvider(state)} · ${state.model?.takeIf { it.isNotBlank() } ?: "默认模型"}$effortSuffix",
        "${agentProvider(state)} · ${state.model?.takeIf { it.isNotBlank() } ?: "default model"}$effortSuffix",
    )
}

/** 额度一行：按会话引擎取对应家的窗口，写法对齐 web 头部 / statusline 的「5h 46%(3h10m)」 */
fun usageLabel(usage: ProviderUsage?, now: Long = System.currentTimeMillis()): String? {
    val windows = usage?.windows?.takeIf { it.isNotEmpty() } ?: return null
    return tr("额度 ", "Quota ") + windows.joinToString(" · ") { w ->
        val eta = usageEta(w.resetsAt, now)
        "${w.label} ${Math.round(w.percent)}%" + (if (eta.isEmpty()) "" else "($eta)")
    }
}

/** 距重置：2d2h / 3h10m / 45m；已过期或解析不了给空串 */
fun usageEta(resetsAt: String?, now: Long = System.currentTimeMillis()): String {
    val at = resetsAt?.let { runCatching { java.time.OffsetDateTime.parse(it).toInstant().toEpochMilli() }.getOrNull() } ?: return ""
    val mins = Math.round((at - now) / 60000.0)
    if (mins <= 0) return ""
    val d = mins / 1440
    val h = (mins % 1440) / 60
    val m = mins % 60
    return when {
        d > 0 -> "${d}d" + (if (h > 0) "${h}h" else "")
        h > 0 -> "${h}h" + (if (m > 0) "${m}m" else "")
        else -> "${m}m"
    }
}

/** 最满的那个窗口过 70%/90% 变色（web/tasks.js 同阈值）：0 正常 / 1 警告 / 2 危险 */
fun usageSeverity(usage: ProviderUsage?): Int {
    val worst = usage?.windows?.maxOfOrNull { it.percent } ?: 0.0
    return if (worst >= 90) 2 else if (worst >= 70) 1 else 0
}

fun sessionConfigIsNoop(
    currentProvider: String,
    currentModel: String,
    currentEffort: String,
    provider: String,
    model: String,
    effort: String,
): Boolean = currentProvider == provider && currentModel == model && currentEffort == effort
