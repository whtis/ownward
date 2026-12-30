package ai.ownward.app.ui

import ai.ownward.app.data.AgentState
import ai.ownward.app.data.ApiException
import ai.ownward.app.data.AssistantUpload
import ai.ownward.app.data.Decision
import ai.ownward.app.data.DevMessagesResult
import ai.ownward.app.data.DevMsg
import ai.ownward.app.data.ImageEncoder
import ai.ownward.app.data.MessageQuote
import ai.ownward.app.data.OutImage
import ai.ownward.app.data.OwnwardClient
import ai.ownward.app.data.WorkItemsPayload
import ai.ownward.app.data.WorkSnapshotOrder
import ai.ownward.app.data.PendingPerm
import ai.ownward.app.data.ProviderUsage
import ai.ownward.app.data.ReadUploadResult
import ai.ownward.app.data.SessionReceipt
import ai.ownward.app.data.UploadLimits
import ai.ownward.app.data.UploadReader
import ai.ownward.app.data.AssistantThreadOrigin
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
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.Info
import androidx.compose.material.icons.filled.Layers
import androidx.compose.material.icons.filled.MoreVert
import androidx.compose.material.icons.automirrored.outlined.CallSplit
import androidx.compose.material.icons.filled.PushPin
import androidx.compose.material.icons.filled.RemoveCircleOutline
import androidx.compose.material.icons.filled.Warning
import androidx.compose.material.icons.outlined.Archive
import androidx.compose.material.icons.outlined.MarkEmailRead
import androidx.compose.material.icons.outlined.MarkEmailUnread
import androidx.compose.material.icons.outlined.PushPin
import androidx.compose.material.icons.outlined.Unarchive
import androidx.compose.material3.CenterAlignedTopAppBar
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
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
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewmodel.compose.viewModel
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
        val alert: TurnAlert? = null,
    ) : StreamRow(segKey)
}

// 绑到导航栈的这一页。返回时保留原草稿，避免把大图的 base64 放进 SavedState。
internal class TaskDraft : ViewModel() {
    val input = mutableStateOf("")
    val quote = mutableStateOf<QuoteDraft?>(null)
    val images = mutableStateOf<List<Pair<Uri, OutImage>>>(emptyList())
    val uploads = mutableStateOf<List<AssistantUpload>>(emptyList())
    val uploadScope = mutableStateOf<String?>(null)
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun TaskDetailScreen(
    client: OwnwardClient,
    taskId: String,
    onBack: () -> Unit,
    onOpenTask: (String) -> Unit = {},
    onOpenAssistant: (String) -> Unit = {},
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
    val fast = rememberCodexFast(client)
    val fastProvider = state?.providerId?.ifBlank { null } ?: state?.backend
    val quota = rememberQuota(client, state?.quotaEngine()?.takeIf { error == null }, timezone, verifiedSession = true)

    // 统一抽屉（过程 / 改动 / 任务）+ 引擎三元组面板
    var sheetTab by remember(taskId) { mutableStateOf<SessionSheetTab?>(if (initialView == "process") SessionSheetTab.PROCESS else null) }
    var sheetTurnStart by remember(taskId) { mutableStateOf<Int?>(null) }
    var showEngineSheet by remember { mutableStateOf(false) }

    // 输入与附件（支持图片 + 文件，对齐主助手页）
    val draft = viewModel(key = taskId) { TaskDraft() }
    var input by draft.input
    var pendingImages by draft.images
    var pendingUploads by draft.uploads
    var uploadScope by draft.uploadScope
    var quoteDraft by draft.quote
    var quoteMutationId by rememberSaveable(taskId, input, quoteDraft, pendingImages, pendingUploads, uploadScope) {
        mutableStateOf<String?>(null)
    }
    var uploadingCount by remember(taskId) { mutableIntStateOf(0) }
    var sending by remember(taskId) { mutableStateOf(false) }
    var isArchived by remember(taskId) { mutableStateOf(false) }
    var optimisticSends by remember(taskId) { mutableStateOf<List<OptimisticSend>>(emptyList()) }

    // 底部请求坞：多条审批时允许切看，深链 focusRequestId 优先置顶
    var activePendingId by remember(taskId, focusRequestId) { mutableStateOf(focusRequestId) }

    // 线程定位
    var focusOrd by remember(taskId, threadIndex) { mutableStateOf<Int?>(null) }
    var focusDone by remember(taskId, threadIndex) { mutableStateOf(threadIndex == null) }

    var showFork by remember(taskId) { mutableStateOf(false) }
    val forkBlocked = forkBlockReason(state, detail?.item?.kind) ?: when {
        uploadingCount > 0 -> tr("请等待附件上传完成", "Wait for uploads to finish")
        sending -> tr("请等待消息发送完成", "Wait for the message to send")
        else -> null
    }
    val scope = rememberCoroutineScope()
    val context = androidx.compose.ui.platform.LocalContext.current
    val listState = rememberLazyListState()
    val snackbar = remember { SnackbarHostState() }

    val cardId = itemCardId(taskId, threadIndex)
    val workOrder = remember(client, cardId) { WorkSnapshotOrder() }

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

                val (beforeProc, afterProc) = splitMainForProc(visibleMain, msgs)
                beforeProc.forEach { msgIdx ->
                    val m = msgs.getOrNull(msgIdx) ?: return@forEach
                    val fail = m.role == "system" && isFailureSystemMsgSplit(m)
                    add(StreamRow.Message("m-${msgIdx + omitted}", m, msgIdx, seg, fail))
                }
                if (!seg.running && seg.process.isNotEmpty()) {
                    val te = matchSegmentTurnEnd(msgs, segs, segIdx, state?.turnEnds.orEmpty())
                    add(StreamRow.ProcEntry("p-$turnStart", seg, turnStart, segmentSummary(seg, msgs), segmentAlert(seg, msgs, te)))
                }
                afterProc.forEach { msgIdx ->
                    val m = msgs.getOrNull(msgIdx) ?: return@forEach
                    add(StreamRow.Message("m-${msgIdx + omitted}", m, msgIdx, seg, false))
                }
            }
        }
    }
    val headerAlert = remember(segs, state?.messages, state?.turnEnds, detail?.card?.failed, detail?.item?.status, detail?.item?.exitCode) {
        val msgs = state?.messages.orEmpty()
        val last = segs.lastOrNull() ?: return@remember null
        val te = matchSegmentTurnEnd(msgs, segs, segs.lastIndex, state?.turnEnds.orEmpty())
        val taskFailed = detail?.card?.failed == true || (detail?.item?.status == "exited" && (detail?.item?.exitCode ?: 0) != 0)
        segmentAlert(last, msgs, te, taskFailed)
    }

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

    var autoMarkedSeenForVisit by remember(cardId) { mutableStateOf(false) }
    var manualUnreadGuarded by remember(cardId) { mutableStateOf(false) }
    var markingUnread by remember(cardId) { mutableStateOf(false) }

    fun applyOptimisticCardSeen(seen: Boolean) {
        val cur = detail ?: return
        val card = cur.card ?: return
        val next = cur.copy(
            card = card.copy(
                seen = seen,
                fresh = !seen,
                manualUnread = !seen,
                unreadCount = null,
            ),
        )
        detail = next
        SessionSnapshotCache.put(taskId, state, next, etag, msgTail)
    }

    suspend fun refreshDetail() {
        try {
            val d = client.workItemDetail(cardId)
            if (d != detail) {
                detail = d
                SessionSnapshotCache.put(taskId, state, d, etag, msgTail)
            }
            if (!autoMarkedSeenForVisit && !manualUnreadGuarded && d.card != null && canAutoMarkSeen(d.card) &&
                pendingList.isEmpty() && approvalCenter?.items.orEmpty().none { it.pendingKey == taskId || it.pendingKey == cardId }) {
                autoMarkedSeenForVisit = true
                applyOptimisticCardSeen(true)
                runCatching { client.workItemsSeen(listOf(d.card.id)) }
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
    }

    Poller(key = "item-$cardId") {
        refreshDetail()
        if (state?.turn == "running") 10_000L else 30_000L
    }

    Poller(key = "task-$taskId") {
        refresh()
        if (state?.turn == "running" || state?.hasActiveDeliveryReceipt == true) 2500L else 8000L
    }

    LaunchedEffect(client, cardId) {
        while (true) {
            try {
                var source: WorkSnapshotOrder.Stream? = null
                client.events().collect { (ev, data) ->
                    if (source == null) source = workOrder.beginStream()
                    if (ev == "decision" && decisionConcerns(data, taskId)) {
                        applyDecisionEvent(data)
                        refresh(force = true)
                    }
                    if (ev == "work") {
                        val board = runCatching { ai.ownward.app.data.AppJson.decodeFromString<WorkItemsPayload>(data) }
                            .getOrNull() ?: return@collect
                        if (workOrder.receive(board, stream = source) != WorkSnapshotOrder.Result.APPLY) return@collect
                        if (state?.hasActiveDeliveryReceipt == true) {
                            refresh(force = true)
                        }
                        val card = board.items.firstOrNull { it.id == cardId }
                        val cur = detail?.card
                        if (card != null && (cur == null || card.lastAt != cur.lastAt || card.column != cur.column || card.pending != cur.pending || card.collaboration != cur.collaboration || card.seen != cur.seen || card.manualUnread != cur.manualUnread)) {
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

    // 滚动状态机（按 dp 缩放阈值 + 手势隔离）：仅用户拖动时更新贴底态，隐藏工具消息与流式 partial 增长绝不强抢滚动位置
    val density = LocalDensity.current
    val attachPx = with(density) { 24.dp.roundToPx() }
    val detachPx = with(density) { 56.dp.roundToPx() }
    val jumpButtonPx = with(density) { 120.dp.roundToPx() }
    var scrollState by remember(taskId, threadIndex) {
        mutableStateOf(ReverseScrollState(pinnedToBottom = threadIndex == null))
    }
    LaunchedEffect(listState, attachPx, detachPx, jumpButtonPx) {
        var wasScrolling = false
        snapshotFlow {
            Triple(
                listState.firstVisibleItemIndex,
                listState.firstVisibleItemScrollOffset,
                listState.isScrollInProgress,
            )
        }.collect { (idx, off, scrolling) ->
            val active = scrolling || wasScrolling
            scrollState = updateReverseScrollState(
                current = scrollState,
                firstVisibleItemIndex = idx,
                firstVisibleItemScrollOffsetPx = off,
                isUserScrolling = active,
                attachPx = attachPx,
                detachPx = detachPx,
                jumpButtonPx = jumpButtonPx,
            )
            wasScrolling = scrolling
        }
    }

    val bottomTailKey: String? = when {
        optimisticSends.isNotEmpty() -> "opt-${optimisticSends.last().id}"
        running -> "live-tail"
        streamRows.isNotEmpty() -> streamRows.last().key
        else -> null
    }
    var prevBottomTailKey by remember(taskId) { mutableStateOf<String?>(null) }
    var prevRunning by remember(taskId) { mutableStateOf(running) }
    var prevLastRowKey by remember(taskId) { mutableStateOf<String?>(streamRows.lastOrNull()?.key) }
    LaunchedEffect(bottomTailKey, running, focusDone) {
        val lastRowKey = streamRows.lastOrNull()?.key
        val savedOffset = listState.firstVisibleItemScrollOffset
        val savedIndex = listState.firstVisibleItemIndex
        val hadNewMsg = lastRowKey != null && lastRowKey != prevLastRowKey
        if (shouldPreserveOffsetOnLiveFinish(
                wasRunning = prevRunning,
                isRunning = running,
                pinnedToBottom = scrollState.pinnedToBottom,
                firstVisibleItemIndex = savedIndex,
                firstVisibleItemScrollOffsetPx = savedOffset,
                hadNewMessageAtBottom = hadNewMsg,
            )
        ) {
            listState.scrollToItem(0, savedOffset)
        } else if (shouldAutoScrollReverseBottom(
                focusDone = focusDone,
                pinnedToBottom = scrollState.pinnedToBottom,
                isUserScrolling = listState.isScrollInProgress,
                prevBottomTailKey = prevBottomTailKey,
                nextBottomTailKey = bottomTailKey,
            )
        ) {
            listState.scrollToItem(0)
        }
        prevBottomTailKey = bottomTailKey
        prevRunning = running
        prevLastRowKey = lastRowKey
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
            scrollState = scrollState.copy(pinnedToBottom = false)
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

    val canQuote = !sending && !isArchived && state?.control == "ownward" && state?.operability != "read-only" &&
        pendingList.isEmpty()

    fun sendPayload(
        text: String,
        images: List<OutImage>,
        draftUploadScope: String?,
        fileNames: List<String>,
        mutationId: String = "m-${UUID.randomUUID()}",
        quote: MessageQuote? = null,
        onConfirmed: (() -> Unit)? = null,
    ) {
        if (client.codexFast.state.value.blocksSend(fastProvider)) return
        if (text.isBlank() && images.isEmpty() && fileNames.isEmpty()) return
        if (quote != null && (!canQuote || sending || !validQuoteReply(text))) return
        if (quote == null) {
            val opt = OptimisticSend(
                id = mutationId,
                text = text,
                imageCount = images.size,
                fileNames = fileNames,
                baseUserCount = (state?.omitted ?: 0) + (state?.messages?.count { it.role == "user" } ?: 0),
            )
            optimisticSends = optimisticSends.filterNot { it.id == mutationId } + opt
        }
        scrollState = ReverseScrollState(pinnedToBottom = true, showJumpButton = false)
        sending = true
        scope.launch {
            runCatching { listState.animateScrollToItem(0) }
            try {
                val result = client.devSend(
                    id = taskId,
                    text = text,
                    images = images,
                    uploadScope = draftUploadScope,
                    clientMutationId = mutationId,
                    quote = quote,
                )
                if (!result.ok) error(result.msg.ifBlank { tr("发送失败", "Send failed") })
                onConfirmed?.invoke()
                manualUnreadGuarded = false
                etag = null
                refresh(force = true)
            } catch (e: Exception) {
                if (e is CancellationException) throw e
                val msg = e.message ?: tr("发送失败", "Send failed")
                optimisticSends = optimisticSends.map { if (it.id == mutationId) it.copy(failedError = msg) else it }
                snackbar.showSnackbar(msg)
            } finally {
                sending = false
            }
        }
    }

    fun sendFromComposer() {
        if (client.codexFast.state.value.blocksSend(fastProvider)) return
        val text = input.trim()
        val images = pendingImages.map { it.second }
        val files = pendingUploads.map { it.name }
        val sc = if (files.isNotEmpty()) uploadScope else null
        if (text.isBlank() && images.isEmpty() && files.isEmpty()) return
        // 引用回复保留完整草稿直到服务端确认。超时重试复用原 ID，不走无附件的乐观消息重发。
        val reply = quoteDraft
        if (reply != null) {
            if (!canQuote || sending || uploadingCount > 0 || !reply.allowsReply(text, cardId)) return
            val id = quoteMutationId ?: "m-${UUID.randomUUID()}".also { quoteMutationId = it }
            sendPayload(text, images, sc, files, mutationId = id, quote = reply.quote) {
                if (quoteDraft == reply) {
                    if (input.trim() == text) input = ""
                    quoteDraft = null
                    quoteMutationId = null
                    pendingImages = emptyList()
                    pendingUploads = emptyList()
                    uploadScope = null
                }
            }
            return
        }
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
    var isPinned by remember { mutableStateOf(false) }
    var pinning by remember { mutableStateOf(false) }
    var archiving by remember(taskId) { mutableStateOf(false) }
    LaunchedEffect(taskId) {
        runCatching { client.pinnedSessions() }.onSuccess { res ->
            isPinned = res.pinned.any { it.kind == "task" && it.ref == taskId }
        }
        runCatching { client.archivedSessions() }.onSuccess { res ->
            if (res.ok) isArchived = taskId in res.archived
        }
    }
    fun toggleArchive() {
        if (archiving) return
        val restore = isArchived
        archiving = true
        scope.launch {
            try {
                client.archiveSessions(listOf(taskId), restore = restore)
                isArchived = !restore
                snackbar.showSnackbar(if (restore) tr("已恢复到工作中", "Restored to active") else tr("已归档", "Archived"))
                refreshDetail()
            } catch (e: Exception) {
                if (e is CancellationException) throw e
                snackbar.showSnackbar(e.message ?: tr("操作失败", "Action failed"))
            } finally {
                archiving = false
            }
        }
    }
    fun togglePin() {
        if (pinning) return
        val next = !isPinned
        pinning = true
        scope.launch {
            try {
                client.setSessionPinned(
                    kind = "task",
                    ref = taskId,
                    pin = next,
                    project = detail?.card?.who?.project?.takeIf { it.isNotEmpty() },
                    title = detail?.card?.title?.takeIf { it.isNotEmpty() } ?: detail?.item?.title?.takeIf { it.isNotEmpty() },
                )
                isPinned = next
                snackbar.showSnackbar(if (next) tr("已置顶到顶部", "Pinned to top") else tr("已取消置顶", "Unpinned"))
            } catch (e: Exception) {
                if (e is CancellationException) throw e
                snackbar.showSnackbar(e.message ?: tr("置顶失败", "Pin failed"))
            } finally {
                pinning = false
            }
        }
    }
    fun markSeen() {
        val card = detail?.card ?: return
        if ((card.seen && !card.manualUnread) || markingSeen) return
        markingSeen = true
        manualUnreadGuarded = false
        autoMarkedSeenForVisit = true
        applyOptimisticCardSeen(true)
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

    fun markUnread() {
        val card = detail?.card ?: return
        if (!canMarkUnread(card) || markingUnread) return
        markingUnread = true
        manualUnreadGuarded = true
        autoMarkedSeenForVisit = true
        applyOptimisticCardSeen(false)
        scope.launch {
            try {
                client.workItemsUnread(listOf(card.id))
                snackbar.showSnackbar(tr("已标为未读", "Marked as unread"))
            } catch (e: ApiException) {
                if (e.errorCode == "WORK_ITEM_GONE") snackbar.showSnackbar(tr("已标为未读", "Marked as unread"))
                else {
                    manualUnreadGuarded = false
                    snackbar.showSnackbar(e.message ?: tr("标记失败", "Failed to mark unread"))
                }
            } catch (e: Exception) {
                if (e is CancellationException) throw e
                manualUnreadGuarded = false
                snackbar.showSnackbar(e.message ?: tr("标记失败", "Failed to mark unread"))
            } finally {
                markingUnread = false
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
                                Icon(Icons.Outlined.MarkEmailRead, tr("标为已读", "Mark as read"), tint = ownwardColors.Accent)
                            }
                        } else if (quickCard != null && canMarkUnread(quickCard)) {
                            IconButton(enabled = !markingUnread, onClick = { markUnread() }) {
                                Icon(Icons.Outlined.MarkEmailUnread, tr("标为未读", "Mark as unread"), tint = MaterialTheme.colorScheme.onSurfaceVariant)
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
                                if (headerAlert != null && headerAlert.tone != "muted") {
                                    Box(
                                        Modifier
                                            .size(8.dp)
                                            .background(if (headerAlert.tone == "warn") ownwardColors.Warn else ownwardColors.Danger, CircleShape)
                                            .align(Alignment.TopEnd),
                                    )
                                }
                            }
                        }
                        Box {
                            var menu by remember { mutableStateOf(false) }
                            IconButton(onClick = { menu = true }) {
                                Icon(Icons.Filled.MoreVert, tr("会话操作", "Session actions"))
                            }
                            DropdownMenu(expanded = menu, onDismissRequest = { menu = false }) {
                                DropdownMenuItem(
                                    text = { Text(tr("任务详情", "Task details")) },
                                    leadingIcon = { Icon(Icons.Filled.Info, null) },
                                    enabled = state != null,
                                    onClick = { menu = false; sheetTab = SessionSheetTab.TASK },
                                )
                                DropdownMenuItem(
                                    text = {
                                        Column {
                                            Text(tr("分叉", "Fork"))
                                            forkBlocked?.let { Text(it, style = MaterialTheme.typography.bodySmall) }
                                        }
                                    },
                                    leadingIcon = { Icon(Icons.AutoMirrored.Outlined.CallSplit, null) },
                                    enabled = forkBlocked == null,
                                    onClick = { menu = false; showFork = true },
                                )
                                DropdownMenuItem(
                                    text = { Text(if (isPinned) tr("取消置顶", "Unpin") else tr("置顶", "Pin")) },
                                    leadingIcon = { Icon(if (isPinned) Icons.Filled.PushPin else Icons.Outlined.PushPin, null) },
                                    enabled = !pinning,
                                    onClick = { menu = false; togglePin() },
                                )
                                if (isArchived || (!running && pendingList.isEmpty() && (detail?.card?.let(::canArchiveMobileItem) ?: true))) {
                                    DropdownMenuItem(
                                        text = { Text(if (isArchived) tr("恢复到工作中", "Restore to active") else tr("归档", "Archive")) },
                                        leadingIcon = { Icon(if (isArchived) Icons.Outlined.Unarchive else Icons.Outlined.Archive, null) },
                                        enabled = !archiving,
                                        onClick = { menu = false; toggleArchive() },
                                    )
                                }
                            }
                        }
                    },
                    colors = TopAppBarDefaults.centerAlignedTopAppBarColors(containerColor = Color.Transparent),
                )
                if (isArchived) {
                    Row(
                        Modifier
                            .fillMaxWidth()
                            .background(ownwardColors.Surface2)
                            .padding(horizontal = 16.dp, vertical = 4.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Icon(Icons.Outlined.Archive, null, tint = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.size(14.dp))
                        Spacer(Modifier.width(6.dp))
                        Text(
                            tr("这个会话已归档：对话保留，有新活动会自动回到工作中", "Archived session: history preserved, new activity restores it."),
                            style = MaterialTheme.typography.labelSmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                            modifier = Modifier.weight(1f),
                        )
                        TextButton(
                            enabled = !archiving,
                            onClick = { toggleArchive() },
                            contentPadding = PaddingValues(horizontal = 8.dp, vertical = 0.dp),
                        ) {
                            Text(tr("恢复", "Restore"), style = MaterialTheme.typography.labelSmall)
                        }
                    }
                }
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
                    quota = quota,
                    tools = {
                        if (fastProvider == "codex") Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                            TextButton(onClick = { showEngineSheet = true }, modifier = Modifier.weight(1f)) {
                                Text(state?.model.orEmpty().ifBlank { "Codex" }, maxLines = 1, overflow = TextOverflow.Ellipsis,
                                    style = MaterialTheme.typography.labelSmall)
                                if (state?.codexServiceTier == "priority") Text(tr(" · 当前 Fast", " · Thread Fast"), style = MaterialTheme.typography.labelSmall)
                            }
                            CodexFastButton(client, fast, state?.model.orEmpty(), !sending) { snackbar.showSnackbar(it) }
                        }
                    },
                    input = input,
                    onInput = { input = it },
                    pendingImages = pendingImages,
                    onRemoveImage = { uri -> if (!sending) pendingImages = pendingImages.filterNot { it.first == uri } },
                    onPickImages = {
                        photoPicker.launch(PickVisualMediaRequest(ActivityResultContracts.PickVisualMedia.ImageOnly))
                    },
                    pendingUploads = pendingUploads,
                    uploadingCount = uploadingCount,
                    onRemoveUpload = { if (!sending) removeUpload(it) },
                    onPickFiles = { filePicker.launch(arrayOf("*/*")) },
                    canSend = !fast.blocksSend(fastProvider) && (if (quoteDraft != null) canQuote else !sending && state?.control == "ownward" && state?.operability != "read-only"),
                    quoteDraft = quoteDraft,
                    onClearQuote = { quoteDraft = null },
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
        val readOnlyAsk = state?.control != "ownward" || state?.operability == "read-only" || dockHandlingQuestion || fast.blocksSend(fastProvider)
        val submitAskHandler: (suspend (String) -> Boolean)? = remember(client, taskId, readOnlyAsk, fastProvider) {
            if (readOnlyAsk) null else { text ->
                try {
                    check(!client.codexFast.state.value.blocksSend(fastProvider)) { tr("正在保存 Fast 设置，请稍候", "Saving Fast settings; please wait") }
                    client.devSend(taskId, text, emptyList())
                    etag = null
                    refresh(force = true)
                    true
                } catch (e: Exception) {
                    if (e is CancellationException) throw e
                    snackbar.showSnackbar(e.message ?: tr("提交失败", "Submit failed"))
                    false
                }
            }
        }

        ConversationSharing(
            session = cardId,
            candidates = {
                val lines = streamRows.filterIsInstance<StreamRow.Message>().mapNotNull { it.msg.shareLine(it.localIdx) }
                val partial = state?.partial.orEmpty().trim()
                if (running && partial.isNotEmpty()) lines + ShareLine("partial", false, partial) else lines
            },
            insets = padding,
            onQuote = if (canQuote) { draftQuote -> quoteDraft = draftQuote } else null,
            listen = sheetTab == null && !showEngineSheet && !showFork,
        ) {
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
                            sendPayload(opt.text, emptyList(), null, opt.fileNames, mutationId = opt.id)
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
                            tools = lastSeg?.let { if (it.hasCallIds) it.toolCalls else it.tools } ?: 0,
                            hasCallIds = lastSeg?.hasCallIds == true,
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
                                alert = row.alert,
                                onClick = {
                                    sheetTurnStart = row.turnStart
                                    sheetTab = SessionSheetTab.PROCESS
                                },
                            )
                        }
                        is StreamRow.Message -> {
                            if (row.isFailure) {
                                val user = row.seg.main.mapNotNull { allMsgs.getOrNull(it) }.firstOrNull { it.role == "user" }
                                val userAsk = user?.text?.trim().orEmpty()
                                FailureMessageCard(
                                    text = row.msg.text,
                                    onRetry = if (canQuote && userAsk.isNotEmpty() && (user?.quote == null || validQuoteReply(userAsk))) {
                                        { sendPayload(userAsk, emptyList(), null, emptyList(), quote = user?.quote) }
                                    } else null,
                                )
                            } else if (row.msg.role == "system" && (row.msg.name == "handoff" || row.msg.name == "fork" || row.msg.name == "compact")) {
                                DividerSystemRow(
                                    row.msg.text.ifBlank {
                                        when (row.msg.name) {
                                            "fork" -> tr("已从原会话分叉", "Forked from previous session")
                                            "compact" -> tr("系统自动压缩上下文", "System auto-compacted context")
                                            else -> tr("已切换引擎，旧会话历史保留", "Engine switched, history preserved")
                                        }
                                    },
                                )
                            } else if (row.msg.role == "system" && (row.msg.name == "warning" || row.msg.name == "role-dirty")) {
                                WarningSystemCard(row.msg.text)
                            } else if (row.msg.role == "system" && row.msg.name == "delivery-receipt") {
                                DeliveryReceiptCard(
                                    receipt = row.msg.receipt,
                                    fallbackText = row.msg.text,
                                    ts = row.msg.ts,
                                    timezone = timezone,
                                )
                            } else {
                                DevMessageRow(
                                    msg = row.msg,
                                    client = client,
                                    allMsgs = allMsgs,
                                    msgIndex = row.localIdx,
                                    readOnlyAsk = readOnlyAsk,
                                    onSubmitAsk = submitAskHandler,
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
                detail?.assistantThread?.takeIf { it.threadId.isNotBlank() && it.history.isNotEmpty() }?.let { origin ->
                    item(key = "origin-" + origin.threadId) { AssistantOriginHistory(origin) }
                }
            }

            // 悬浮「↓ 最新」胶囊：上翻阅读历史时轻轻出现，点一下回到最新
            AnimatedVisibility(
                visible = scrollState.showJumpButton,
                enter = fadeIn(),
                exit = fadeOut(),
                modifier = Modifier
                    .align(Alignment.BottomEnd)
                    .padding(end = 16.dp, bottom = padding.calculateBottomPadding() + 12.dp),
            ) {
                Surface(
                    onClick = {
                        scrollState = ReverseScrollState(pinnedToBottom = true, showJumpButton = false)
                        scope.launch { listState.animateScrollToItem(0) }
                    },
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

    if (showFork) ForkDialog(client, taskId, forkBlocked, state = state, onDismiss = { showFork = false }, onOpenTask = onOpenTask)

    sheetTab?.let { activeTab ->
        SessionDrawerSheet(
            client = client,
            taskId = taskId,
            state = state,
            detail = detail,
            segs = segs,
            quota = quota,
            forkBlocked = forkBlocked,
            onFork = { sheetTab = null; showFork = true },
            allowFullAccess = allowFullAccess,
            timezone = timezone,
            initialTab = activeTab,
            initialTurnStart = sheetTurnStart,
            onDismiss = { sheetTab = null },
            onOpenEngineSheet = { showEngineSheet = true },
            onOpenAssistant = onOpenAssistant,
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
private fun AssistantOriginHistory(origin: AssistantThreadOrigin) {
    var expanded by rememberSaveable(origin.threadId) { mutableStateOf(false) }
    val count = origin.history.size
    Column(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 8.dp)) {
        TextButton(onClick = { expanded = !expanded }) {
            Text(if (expanded) tr("收起派发前的对话", "Hide earlier messages")
                else tr("派发前的对话（$count 条）", "Before dispatch ($count)"))
        }
        if (expanded) {
            origin.history.forEach { message ->
                Text(if (message.role == "user") tr("我", "Me") else tr("主助手", "Assistant"),
                    style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                androidx.compose.foundation.text.selection.SelectionContainer {
                    Text(message.text, style = MaterialTheme.typography.bodySmall, modifier = Modifier.padding(bottom = 12.dp))
                }
            }
        }
    }
}

@Composable
private fun ProcEntryRow(summary: SegmentSummary, alert: TurnAlert? = null, onClick: () -> Unit) {
    val parts = buildList {
        if (summary.tools > 0) {
            add(
                if (summary.hasCallIds) tr("${summary.toolCalls} 次调用", "${summary.toolCalls} calls")
                else tr("工具记录 ${summary.tools} 条", "${summary.tools} tool logs"),
            )
        } else if (summary.thinking > 0) {
            add(tr("思考 ${summary.thinking} 次", "${summary.thinking} thoughts"))
        }
        if (summary.edits > 0) {
            add(
                if (summary.editsProven) tr("改 ${summary.edits} 个文件", "${summary.edits} files")
                else tr("涉及 ${summary.edits} 个文件", "${summary.edits} files touched"),
            )
        }
        val dur = durationText(summary.durationMs)
        if (dur.isNotEmpty()) add(dur)
    }.ifEmpty { listOf(tr("过程 ${summary.processCount} 条", "${summary.processCount} events")) }
    val ver = formatVerifySummary(summary.verifications)
    val borderColor = when (alert?.tone) {
        "bad" -> ownwardColors.Danger.copy(alpha = 0.35f)
        "warn" -> ownwardColors.Warn.copy(alpha = 0.35f)
        else -> ownwardColors.OutlineFaint
    }

    Surface(
        onClick = onClick,
        shape = RoundedCornerShape(10.dp),
        color = ownwardColors.Surface2.copy(alpha = 0.7f),
        border = BorderStroke(1.dp, borderColor),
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
            if (ver != null) {
                Spacer(Modifier.width(8.dp))
                Text(
                    ver.text,
                    style = MaterialTheme.typography.labelSmall,
                    color = when (ver.tone) {
                        "ok" -> ownwardColors.Success
                        "bad" -> ownwardColors.Danger
                        else -> MaterialTheme.colorScheme.onSurfaceVariant
                    },
                    fontWeight = FontWeight.Medium,
                    maxLines = 1,
                )
            }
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
    hasCallIds: Boolean = false,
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
                    if (tools > 0) (if (hasCallIds) tr("第 $tools 次调用", "Call $tools") else tr("工具记录 $tools 条", "$tools tool logs")) else "",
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
            MessageBody(partial, Modifier.fillMaxWidth().padding(top = 8.dp), ShareLine("partial", false, partial)) {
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
                    MessageBody(opt.text) { InlineText(rememberInline(opt.text, plain = true), style = MaterialTheme.typography.bodyLarge) }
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
        modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 6.dp),
    ) {
        Column(Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            MessageBody(text) { InlineText(rememberInline(text, plain = true), style = MaterialTheme.typography.bodySmall, color = ownwardColors.Danger) }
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
        modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 4.dp),
    ) {
        MessageBody(text, Modifier.padding(horizontal = 12.dp, vertical = 8.dp)) { InlineText(rememberInline(text, plain = true), style = MaterialTheme.typography.bodySmall, color = ownwardColors.Warn) }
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
    val windows = validWindows(usage, agy = false, now).ifEmpty { return null }
    return tr("已用 ", "Used ") + windows.joinToString(" · ") { w ->
        val eta = usageEta(w.resetsAt, now)
        w.windowText() + (if (eta.isEmpty()) "" else "($eta)")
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
    val worst = usage?.windows?.mapNotNull { it.percent }?.maxOrNull() ?: 0.0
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

private fun formatReceiptStamp(iso: String?, timezone: String?): String {
    if (iso.isNullOrBlank()) return ""
    val ms = ai.ownward.app.data.epochMsOf(kotlinx.serialization.json.JsonPrimitive(iso))
    if (ms <= 0L) return ""
    val zone = runCatching { timezone?.takeIf { it.isNotBlank() }?.let { java.time.ZoneId.of(it) } }.getOrNull()
        ?: java.time.ZoneId.systemDefault()
    return java.time.format.DateTimeFormatter.ofPattern("MM-dd HH:mm").withZone(zone)
        .format(java.time.Instant.ofEpochMilli(ms))
}

private fun formatReceiptTimeRange(actedAt: String?, endedAt: String?, timezone: String?): String {
    val start = formatReceiptStamp(actedAt, timezone)
    if (start.isEmpty()) return ""
    val end = formatReceiptStamp(endedAt, timezone)
    if (end.isEmpty() || end == start) return start
    return if (start.take(5) == end.take(5)) "$start → ${end.drop(6)}" else "$start → $end"
}

private fun safeHttpUrl(raw: String?): String? {
    val u = raw?.trim() ?: return null
    return if (u.startsWith("https://", ignoreCase = true) || u.startsWith("http://", ignoreCase = true)) u else null
}

private fun receiptPrLabel(url: String): String {
    val m = Regex("/(?:pull|merge_requests)/(\\d+)\\b", RegexOption.IGNORE_CASE).find(url)
    val n = m?.groupValues?.getOrNull(1)
    return if (!n.isNullOrEmpty()) "PR #$n" else tr("打开 PR", "Open PR")
}

private fun receiptStatusText(r: SessionReceipt?): String = when (r?.status) {
    "running" -> tr("交付执行中", "Delivery in progress")
    "waiting_idle" -> tr("等待 Runner 空闲升级生产", "Waiting for Runner idle to upgrade prod")
    "shipped" -> tr("已上线生产", "Shipped to production")
    "staged" -> tr("已放预发布", "Staged on preview")
    "pr_opened" -> tr("已开 PR", "PR opened")
    "pushed" -> tr("已推送分支", "Branch pushed")
    "skipped" -> tr("已暂不发布", "Release skipped")
    "shelved" -> if (r.kind == "delivery") tr("已暂不交付", "Delivery shelved") else tr("已搁置", "Shelved")
    "decided" -> tr("已拍板", "Decided")
    "failed" -> tr("交付失败", "Delivery failed")
    else -> tr("交付回执", "Delivery receipt")
}

private fun receiptChoiceText(r: SessionReceipt): String = when (r.action) {
    "stage-ship" -> tr("预发布并上线", "Stage & Ship")
    "stage" -> tr("仅放预发布", "Stage only")
    "pr" -> tr("提交并开 PR", "Commit & Open PR")
    "push" -> tr("仅推送分支", "Push branch only")
    "skip" -> if (r.status == "shelved") tr("暂不交付", "Skip delivery") else tr("暂不发布", "Skip release")
    else -> r.choiceLabel
}

/** 会话内交付 / 拍板回执卡（对齐 Web DeliveryReceiptCard 与 iOS DeliveryReceiptCardView）。 */
@Composable
fun DeliveryReceiptCard(
    receipt: SessionReceipt?,
    fallbackText: String,
    ts: String,
    timezone: String?,
) {
    val uriHandler = androidx.compose.ui.platform.LocalUriHandler.current
    val status = receipt?.status ?: "decided"
    val statusColor = when (status) {
        "running", "waiting_idle" -> ownwardColors.Accent
        "shipped", "staged", "pr_opened", "pushed" -> ownwardColors.Success
        "failed" -> ownwardColors.Danger
        else -> ownwardColors.TextDim
    }
    val borderColor = when (status) {
        "running", "waiting_idle" -> ownwardColors.Accent.copy(alpha = 0.38f)
        "shipped", "staged", "pr_opened", "pushed" -> ownwardColors.Success.copy(alpha = 0.35f)
        "failed" -> ownwardColors.Danger.copy(alpha = 0.45f)
        else -> ownwardColors.OutlineFaint
    }
    val containerColor = if (status == "failed") ownwardColors.Danger.copy(alpha = 0.08f) else ownwardColors.Surface2

    Surface(
        shape = RoundedCornerShape(12.dp),
        color = containerColor,
        border = BorderStroke(1.dp, borderColor),
        modifier = Modifier
            .fillMaxWidth()
            .padding(horizontal = 16.dp, vertical = 5.dp),
    ) {
        Column(
            modifier = Modifier.padding(horizontal = 12.dp, vertical = 10.dp),
            verticalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            // 头行：状态 + 点选动作 + 右侧渠道与时间
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                when (status) {
                    "running", "waiting_idle" -> Box(
                        Modifier.size(8.dp).background(ownwardColors.Accent, CircleShape),
                    )
                    "shipped", "staged", "pr_opened", "pushed", "decided" -> Icon(
                        Icons.Filled.Check,
                        contentDescription = null,
                        tint = statusColor,
                        modifier = Modifier.size(14.dp),
                    )
                    "failed" -> Icon(
                        Icons.Filled.Close,
                        contentDescription = null,
                        tint = statusColor,
                        modifier = Modifier.size(14.dp),
                    )
                    else -> Icon(
                        Icons.Filled.RemoveCircleOutline,
                        contentDescription = null,
                        tint = statusColor,
                        modifier = Modifier.size(14.dp),
                    )
                }
                Text(
                    receiptStatusText(receipt),
                    style = MaterialTheme.typography.labelMedium,
                    fontWeight = FontWeight.SemiBold,
                    color = statusColor,
                )
                if (receipt != null) {
                    val choice = receiptChoiceText(receipt)
                    val hideChoice = choice.isEmpty() || status == "skipped" || (status == "shelved" && receipt.kind == "delivery")
                    if (!hideChoice) {
                        Text("·", style = MaterialTheme.typography.labelSmall, color = ownwardColors.TextDim)
                        Text(
                            tr("点选「$choice」", "Selected \"$choice\""),
                            style = MaterialTheme.typography.labelMedium,
                            color = ownwardColors.Text,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                            modifier = Modifier.weight(1f, fill = false),
                        )
                    }
                }
                Spacer(Modifier.weight(1f))
                val via = when (receipt?.via) {
                    "web" -> "Web"
                    "mobile" -> tr("手机", "Mobile")
                    "lark" -> tr("飞书", "Lark")
                    else -> ""
                }
                val whenStr = formatReceiptTimeRange(receipt?.actedAt?.ifBlank { ts } ?: ts, receipt?.endedAt, timezone)
                val right = listOf(via, whenStr).filter { it.isNotEmpty() }.joinToString(" · ")
                if (right.isNotEmpty()) {
                    Text(
                        right,
                        style = MaterialTheme.typography.labelSmall.copy(fontFamily = FontFamily.Monospace),
                        color = ownwardColors.TextDim,
                        maxLines = 1,
                    )
                }
            }

            if (receipt != null) {
                val branchFlow = when {
                    !receipt.branch.isNullOrBlank() && !receipt.targetBranch.isNullOrBlank() && receipt.targetBranch != receipt.branch ->
                        "${receipt.branch} → ${receipt.targetBranch}"
                    !receipt.branch.isNullOrBlank() -> receipt.branch
                    !receipt.targetBranch.isNullOrBlank() -> receipt.targetBranch
                    else -> ""
                }
                if (branchFlow.isNotEmpty() || !receipt.commitSha.isNullOrBlank()) {
                    Row(
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        if (branchFlow.isNotEmpty()) {
                            Text(
                                branchFlow,
                                style = MaterialTheme.typography.labelSmall.copy(fontFamily = FontFamily.Monospace),
                                color = ownwardColors.Text,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                                modifier = Modifier
                                    .weight(1f, fill = false)
                                    .background(ownwardColors.Surface3, RoundedCornerShape(6.dp))
                                    .padding(horizontal = 6.dp, vertical = 2.dp),
                            )
                        }
                        receipt.commitSha?.takeIf { it.isNotBlank() }?.let { sha ->
                            Text(
                                sha,
                                style = MaterialTheme.typography.labelSmall.copy(fontFamily = FontFamily.Monospace),
                                color = ownwardColors.Text,
                                modifier = Modifier
                                    .background(ownwardColors.Surface3, RoundedCornerShape(6.dp))
                                    .padding(horizontal = 6.dp, vertical = 2.dp),
                            )
                        }
                    }
                }

                val facts = buildList {
                    if (receipt.kind == "signoff" && receipt.title.isNotBlank()) add(receipt.title)
                    if (receipt.pushed == true) {
                        add(if (receipt.targetBranch == "master") tr("已推送 origin/master", "Pushed to origin/master") else tr("已推送远端", "Pushed to remote"))
                    } else if (receipt.pushed == false && receipt.targetBranch == "master") {
                        add(tr("仅本地合入", "Merged locally only"))
                    }
                    when {
                        receipt.status == "shipped" && receipt.deployed != false -> add(tr("生产服务已升级", "Production service upgraded"))
                        receipt.status == "staged" -> add(tr("未合入主干（仅预发布）", "Not merged to master (preview only)"))
                        receipt.status == "failed" && receipt.targetBranch == "master" && receipt.deployed == false -> add(tr("尚未升级生产", "Production not upgraded yet"))
                        receipt.status == "skipped" || (receipt.status == "shelved" && receipt.kind == "delivery") -> add(tr("分支与工作区保留", "Branch and worktree kept"))
                        receipt.status == "decided" && receipt.kind == "delivery" && !receipt.summary.isNullOrBlank() -> add(receipt.summary)
                    }
                }
                val prHref = safeHttpUrl(receipt.prUrl)
                val previewHref = safeHttpUrl(receipt.previewUrl)
                if (facts.isNotEmpty() || prHref != null || previewHref != null) {
                    Row(
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        modifier = Modifier.fillMaxWidth(),
                    ) {
                        if (facts.isNotEmpty()) {
                            Text(
                                facts.joinToString(" · "),
                                style = MaterialTheme.typography.bodySmall,
                                color = ownwardColors.TextDim,
                                modifier = Modifier.weight(1f, fill = false),
                            )
                        }
                        if (prHref != null) {
                            Text(
                                "${receiptPrLabel(prHref)} ↗",
                                style = MaterialTheme.typography.bodySmall,
                                fontWeight = FontWeight.Medium,
                                color = ownwardColors.Accent,
                                modifier = Modifier.clickable { runCatching { uriHandler.openUri(prHref) } },
                            )
                        }
                        if (previewHref != null) {
                            Text(
                                tr("打开预发布 ↗", "Open preview ↗"),
                                style = MaterialTheme.typography.bodySmall,
                                fontWeight = FontWeight.Medium,
                                color = ownwardColors.Accent,
                                modifier = Modifier.clickable { runCatching { uriHandler.openUri(previewHref) } },
                            )
                        }
                    }
                }

                if (receipt.isActive && !receipt.phase.isNullOrBlank()) {
                    Text(
                        receipt.phase,
                        style = MaterialTheme.typography.bodySmall,
                        color = ownwardColors.TextDim,
                    )
                }

                if (receipt.status == "failed" && (!receipt.failureStage.isNullOrBlank() || !receipt.errorSummary.isNullOrBlank())) {
                    Column(
                        modifier = Modifier
                            .fillMaxWidth()
                            .background(ownwardColors.Danger.copy(alpha = 0.10f), RoundedCornerShape(8.dp))
                            .padding(horizontal = 10.dp, vertical = 7.dp),
                        verticalArrangement = Arrangement.spacedBy(2.dp),
                    ) {
                        receipt.failureStage?.takeIf { it.isNotBlank() }?.let { st ->
                            Text(
                                tr("失败阶段：$st", "Failed stage: $st"),
                                style = MaterialTheme.typography.labelSmall,
                                fontWeight = FontWeight.SemiBold,
                                color = ownwardColors.Danger,
                            )
                        }
                        receipt.errorSummary?.takeIf { it.isNotBlank() }?.let { err ->
                            Text(
                                err,
                                style = MaterialTheme.typography.bodySmall,
                                color = ownwardColors.Danger,
                            )
                        }
                    }
                }

                if (receipt.status == "shelved" && !receipt.reason.isNullOrBlank()) {
                    Text(
                        tr("理由：${receipt.reason}", "Reason: ${receipt.reason}"),
                        style = MaterialTheme.typography.bodySmall,
                        color = ownwardColors.TextDim,
                    )
                }
            } else if (fallbackText.isNotBlank()) {
                MessageBody(fallbackText) {
                    InlineText(rememberInline(fallbackText, plain = true), style = MaterialTheme.typography.bodySmall, color = ownwardColors.TextDim)
                }
            }
        }
    }
}
