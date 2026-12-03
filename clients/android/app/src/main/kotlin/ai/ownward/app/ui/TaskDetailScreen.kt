package ai.ownward.app.ui

import android.net.Uri
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.PickVisualMediaRequest
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.clickable
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.filled.Check
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.ArrowDropDown
import androidx.compose.material.icons.filled.Info
import androidx.compose.material3.Button
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.CenterAlignedTopAppBar
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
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
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import ai.ownward.app.data.AgentState
import ai.ownward.app.data.ApiException
import ai.ownward.app.data.OwnwardClient
import ai.ownward.app.data.ProviderUsage
import ai.ownward.app.data.ProvidersUsage
import ai.ownward.app.data.ImageEncoder
import ai.ownward.app.data.OutImage
import ai.ownward.app.ui.theme.ownwardColors
import kotlinx.coroutines.launch

/** 会话详情每次向服务端要最后多少条；长会话（几千条、好几 MB）整份轮询会让解码和比对拖垮主线程。「加载更早」每次再多要这么多 */
private const val MSG_PAGE = 400

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun TaskDetailScreen(
    client: OwnwardClient,
    taskId: String,
    onBack: () -> Unit,
    threadIndex: Int? = null,
    initialView: String? = null,
    focusRequestId: String? = null,
) {
    var state by remember { mutableStateOf<AgentState?>(null) }
    // 一件事页的三个视图：结论 / 对话 / 过程（深链 ?view= 指定；默认对话）
    var view by rememberSaveable { mutableStateOf(initialView?.takeIf { it in ai.ownward.app.ITEM_VIEWS } ?: "chat") }
    // GET /api/work/items/:id：头部（原话标题、谁、状态）和结论页都读它
    var detail by remember { mutableStateOf<ai.ownward.app.data.WorkItemDetailLite?>(null) }
    var detailError by remember { mutableStateOf<String?>(null) }
    var timezone by remember { mutableStateOf<String?>(null) }
    // 深链 ownward://decision/… 进来：滚到那张审批卡（只滚一次；卡已经不在了就算了）
    var focusPermDone by remember { mutableStateOf(focusRequestId == null) }
    // (i) 信息页「审批」一节：本任务记住的规则、最近 10 条已决定（打开时读）
    var infoRules by remember { mutableStateOf<List<ai.ownward.app.data.ApprovalRuleView>?>(null) }
    var infoDecided by remember { mutableStateOf<List<ai.ownward.app.data.Decision>?>(null) }
    var msgTail by remember { mutableStateOf(MSG_PAGE) }
    // 折叠只在消息变了时重算（不放在 LazyColumn 内容里每次重组都跑）；下标平移成全量里的绝对位置
    val feed = remember(state?.messages, state?.omitted) {
        val off = state?.omitted ?: 0
        foldToolRuns(state?.messages ?: emptyList()).map { it.shifted(off) }
    }
    var error by remember { mutableStateOf<String?>(null) }
    // 每张审批卡的状态（按 requestId）：nextPhase 推进，409 已收敛 = 「已在别处处理」
    var phases by remember { mutableStateOf(mapOf<String, CardPhase>()) }
    var allowFullAccess by remember { mutableStateOf(false) }
    var modeMenu by remember { mutableStateOf(false) }
    // 线程卡进来：定位到这一问（GET /api/work/items/:id 的 thread.fromOrd = 全量消息里的下标）
    var focusOrd by remember { mutableStateOf<Int?>(null) }
    var focusDone by remember { mutableStateOf(threadIndex == null) }
    var showInfo by remember { mutableStateOf(false) }
    var showEngineSheet by remember { mutableStateOf(false) }
    var input by remember { mutableStateOf("") }
    var pendingImages by remember { mutableStateOf<List<Pair<Uri, OutImage>>>(emptyList()) }
    var sending by remember { mutableStateOf(false) }
    var providers by remember { mutableStateOf(mapOf<String, List<String>>()) }
    // 各家订阅额度：独立于会话状态，60s 才问一次（服务端也缓存 60s），拿不到就保留上一份
    var usage by remember { mutableStateOf<ProvidersUsage?>(null) }
    var usageAt by remember { mutableStateOf(0L) }
    var handoffTarget by remember { mutableStateOf<String?>(null) }
    var handoffProvider by remember { mutableStateOf("") }
    var handoffModel by remember { mutableStateOf("") }
    var handoffEffort by remember { mutableStateOf("") }
    var handoffError by remember { mutableStateOf<String?>(null) }
    var confirmUnknownHandoff by remember { mutableStateOf(false) }
    var switching by remember { mutableStateOf(false) }
    val scope = rememberCoroutineScope()
    val context = LocalContext.current
    val listState = rememberLazyListState()
    val snackbar = remember { SnackbarHostState() }

    LaunchedEffect(Unit) {
        runCatching { client.providerCatalogModels() }.onSuccess { providers = it }
    }
    LaunchedEffect(Unit) {
        runCatching { client.state() }.onSuccess { allowFullAccess = it.allowFullAccess; timezone = it.timezone }
    }
    val cardId = itemCardId(taskId, threadIndex)
    suspend fun refreshDetail() {
        try {
            val d = client.workItemDetail(cardId)
            if (d != detail) detail = d
            detailError = null
            if (threadIndex != null && !focusDone && focusOrd == null) { focusOrd = d.thread?.fromOrd; if (focusOrd == null) focusDone = true }
        } catch (e: Exception) {
            if (e is kotlinx.coroutines.CancellationException) throw e
            detailError = e.message
            if (threadIndex != null && focusOrd == null) focusDone = true
        }
    }
    // 详情是慢数据：在跑 10s，平时 30s；SSE `work` 里这张卡变了再提前拉
    Poller(key = "item-$cardId") {
        refreshDetail()
        if (state?.turn == "running") 10_000L else 30_000L
    }
    suspend fun loadInfo() {
        infoRules = runCatching { client.approvalRules().filter { it.scope == "session" && it.sessionId == taskId } }.getOrDefault(emptyList())
        infoDecided = runCatching { client.decisions("decided", taskId = taskId, limit = 10) }.getOrDefault(emptyList())
    }
    LaunchedEffect(showInfo) { if (showInfo) loadInfo() }

    suspend fun refresh() {
        try {
            val next = client.devMessages(taskId, tail = msgTail)
            if (next != state) state = next
            error = null
        } catch (e: Exception) {
            error = e.message
        }
        if (System.currentTimeMillis() - usageAt >= 60_000L) {
            usageAt = System.currentTimeMillis()
            runCatching { client.usage() }.onSuccess { usage = it }
        }
    }

    // 运行中 2.5s，空闲 8s；仅前台可见时轮询（codex 定稿的省电策略）
    Poller(key = "task-$taskId") {
        refresh()
        if (state?.turn == "running") 2500L else 8000L
    }
    // SSE `decision`：这个会话的审批有变化（新的要问人 / 别处答掉 / 超时）就立刻刷新，不等下一轮轮询
    LaunchedEffect(taskId) {
        while (true) {
            try {
                client.events().collect { (ev, data) ->
                    if (ev == "decision" && decisionConcerns(data, taskId)) refresh()
                    // 看板投影变了：这张卡的 lastAt / 列变了才重拉详情（帧是整份看板，别每帧都拉）
                    if (ev == "work") {
                        val card = runCatching { ai.ownward.app.data.AppJson.decodeFromString<ai.ownward.app.data.WorkItemsPayload>(data) }
                            .getOrNull()?.items?.firstOrNull { it.id == cardId }
                        val cur = detail?.card
                        if (card != null && (cur == null || card.lastAt != cur.lastAt || card.column != cur.column || card.pending != cur.pending)) refreshDetail()
                    }
                }
            } catch (e: Exception) {
                if (e is kotlinx.coroutines.CancellationException) throw e
            }
            kotlinx.coroutines.delay(3000)
        }
    }

    fun submitDecision(perm: ai.ownward.app.data.PendingPerm, choice: String, answer: String, remember: String) {
        val key = perm.requestId
        val cur = phases[key] ?: CardPhase.Idle
        val started = nextPhase(cur, CardEvent.Submit(choice))
        if (started === cur) return // 提交中 / 已答过：不重复提交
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
            phases = phases + (key to nextPhase(phases[key] ?: started, ev))
            refresh()
        }
    }

    fun setMode(mode: String) {
        modeMenu = false
        scope.launch {
            try {
                val r = client.setApprovalMode(taskId, mode)
                snackbar.showSnackbar(r.msg.ifBlank { tr("已切到「${modeLabel(mode)}」", "Switched to “${modeLabel(mode)}”") })
            } catch (e: Exception) {
                snackbar.showSnackbar(e.message ?: tr("切换失败", "Switch failed"))
            }
            refresh()
        }
    }

    // 列表 reverseLayout 锚定底部（index 0 = 最新）：进任务直接落在最后一条，流式文本增高也不会把尾巴顶出视野；
    // 贴近底部才自动跟随，上翻不抢滚动位置
    // （之前按 layoutInfo.totalItemsCount 算目标：effect 跑在布局之前，首帧时 total 还是 0，从不滚动）
    // 消息只拿尾部时 size 封顶不变，跟随要按全量条数（omitted + size）算
    LaunchedEffect((state?.omitted ?: 0) + (state?.messages?.size ?: 0), state?.partial.isNullOrBlank(), state?.turn, state?.pending?.size) {
        if (focusDone && focusPermDone && listState.firstVisibleItemIndex <= 2) listState.scrollToItem(0)
    }
    // 深链定位到审批卡：reverseLayout 下 pending 倒序排在最底下，第 i 项 = pending[size-1-i]
    LaunchedEffect(state?.pending, view) {
        if (focusPermDone || view != "chat") return@LaunchedEffect
        val p = state?.pending ?: return@LaunchedEffect
        val at = p.indexOfFirst { it.requestId == focusRequestId }
        if (at >= 0) listState.scrollToItem(p.size - 1 - at)
        focusPermDone = true
    }
    // 线程定位：这一问在省掉的前文里就先多要一些，再滚到那一行（reverseLayout：审批卡、进行中那条在最底下）
    LaunchedEffect(focusOrd, feed) {
        val ord = focusOrd ?: return@LaunchedEffect
        if (focusDone) return@LaunchedEffect
        val s = state ?: return@LaunchedEffect
        if (ord < s.omitted) {
            msgTail = s.omitted + s.messages.size - ord + 20
            refresh()
            return@LaunchedEffect
        }
        val fi = threadFeedIndex(feed, ord)
        if (fi >= 0) {
            val head = s.pending.size + if (s.partial.isNotBlank() || s.turn == "running") 1 else 0
            listState.scrollToItem(head + feed.size - 1 - fi)
        }
        focusDone = true
    }

    val picker = rememberLauncherForActivityResult(
        ActivityResultContracts.PickMultipleVisualMedia(ImageEncoder.MAX_IMAGES)
    ) { uris ->
        scope.launch {
            val encoded = uris.mapNotNull { uri ->
                ImageEncoder.fromUri(context, uri)?.let { uri to it }
            }
            pendingImages = (pendingImages + encoded).take(ImageEncoder.MAX_IMAGES)
            if (encoded.size < uris.size) error = tr("部分图片读取失败或超过 5MB", "Some images could not be read or exceed 5 MB")
        }
    }

    fun send() {
        val text = input.trim()
        if (text.isBlank() && pendingImages.isEmpty()) return
        sending = true
        scope.launch {
            try {
                client.devSend(taskId, text, pendingImages.map { it.second })
                input = ""
                pendingImages = emptyList()
                refresh()
            } catch (e: Exception) {
                error = e.message
            } finally {
                sending = false
            }
        }
    }

    // 接管租约：take 取回输入权 / release 交还只旁观（web「接管输入 / 释放输入权」同款，POST /api/dev/control）
    fun setControl(action: String) {
        scope.launch {
            try {
                val r = client.devControl(taskId, action)
                if (!r.ok) error = r.msg
                refresh()
            } catch (e: Exception) {
                error = e.message
            }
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
                if (e is kotlinx.coroutines.CancellationException) throw e
                snackbar.showSnackbar(e.message ?: tr("标记失败", "Failed to mark read"))
            } finally {
                markingSeen = false
            }
            refreshDetail()
        }
    }

    Scaffold(
        containerColor = MaterialTheme.colorScheme.background,
        snackbarHost = { SnackbarHost(snackbar) },
        topBar = {
            // 顶栏 + 计划条 + 错误横幅同属玻璃层，消息流从底下穿过
            // （排队条挪到了输入框上方，见 OwnwardComposer 的 queued）
            Column(Modifier.glassBar()) {
                CenterAlignedTopAppBar(
                    title = {
                        val card = detail?.card
                        val headTitle = card?.title?.ifBlank { null } ?: detail?.ask?.lineSequence()?.firstOrNull()?.ifBlank { null } ?: detail?.item?.title?.ifBlank { null }
                        Row(verticalAlignment = Alignment.CenterVertically) {
                            StatusDot(
                                when {
                                    state == null -> MaterialTheme.colorScheme.onSurfaceVariant
                                    state!!.turn == "running" -> ownwardColors.Success
                                    state!!.alive -> ownwardColors.Accent
                                    else -> MaterialTheme.colorScheme.onSurfaceVariant
                                }
                            )
                            Spacer(Modifier.width(8.dp))
                            Column {
                                // 头部：人的原话当标题；第二行 谁 · 任务号 · 开始时间（详情还没到时退回旧的运行状态）
                                Text(
                                    headTitle ?: when {
                                        state?.turn == "running" -> tr("运行中", "Running")
                                        state != null && state!!.control != "ownward" -> tr("只旁观", "Observing only")
                                        else -> tr("会话", "Session")
                                    },
                                    style = MaterialTheme.typography.titleSmall,
                                    maxLines = 1,
                                    overflow = androidx.compose.ui.text.style.TextOverflow.Ellipsis,
                                )
                                Text(
                                    itemHeadSub(card, taskId, card?.startedAt ?: detail?.item?.startedAt, timezone),
                                    style = MaterialTheme.typography.labelSmall,
                                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                                    maxLines = 1,
                                )
                            }
                        }
                    },
                    navigationIcon = { IconButton(onClick = onBack) { Icon(Icons.AutoMirrored.Filled.ArrowBack, tr("返回", "Back")) } },
                    actions = {
                        val quickCard = detail?.card
                        if (quickCard != null && canQuickMarkSeen(quickCard)) {
                            IconButton(enabled = !markingSeen, onClick = { markSeen() }) {
                                Icon(Icons.Filled.Check, tr("标为已读", "Mark as read"), tint = ownwardColors.Success)
                            }
                        }
                        IconButton(onClick = {
                            state?.let { s ->
                                val currentProvider = agentProvider(s)
                                handoffProvider = currentProvider
                                handoffModel = s.model.orEmpty()
                                handoffEffort = s.effort.orEmpty()
                                handoffError = null
                            }
                            showInfo = true
                        }) { Icon(Icons.Filled.Info, tr("详情", "Details")) }
                    },
                    colors = TopAppBarDefaults.centerAlignedTopAppBarColors(containerColor = Color.Transparent),
                )
                // 一句话状态（WorkModel.itemStatus）：等你的铺暖底
                ItemStatusRow(detail?.card)
                // 额度常驻标题栏下方（web 头部徽标 / iOS 顶部胶囊同款）：哪家引擎就显哪家的窗口，70%/90% 变色；
                // 标题栏高度固定，塞第三行会被裁，所以单独占一行
                state?.let { s ->
                    val providerUsage = usage?.forProvider(agentProvider(s))
                    val label = usageLabel(providerUsage)
                    // 审批档位与额度同一行：只有「全部放行」画红色；点开切档（POST /api/dev/approval-mode）
                    Row(
                        Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 2.dp),
                        horizontalArrangement = Arrangement.Center,
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        // 引擎 · 模型 · 深度 常驻头部：点开弹半屏三元组面板直接切换或跨引擎接力
                        Surface(
                            shape = RoundedCornerShape(999.dp),
                            color = ownwardColors.Surface2,
                            modifier = Modifier.weight(1f, fill = false).clickable { showEngineSheet = true },
                        ) {
                            Text(
                                sessionIdentityLabel(s) + " ▾",
                                style = MaterialTheme.typography.labelSmall,
                                color = MaterialTheme.colorScheme.onSurface,
                                maxLines = 1,
                                overflow = androidx.compose.ui.text.style.TextOverflow.Ellipsis,
                                modifier = Modifier.padding(horizontal = 10.dp, vertical = 3.dp),
                            )
                        }
                        if (s.approvalMode != null || label != null) Spacer(Modifier.width(12.dp))
                        s.approvalMode?.let { mode ->
                            Box {
                                Text(
                                    tr("审批：", "Approvals: ") + modeLabel(mode) + " ▾",
                                    style = MaterialTheme.typography.labelSmall,
                                    color = if (modeIsDanger(mode)) ownwardColors.Danger else MaterialTheme.colorScheme.onSurfaceVariant,
                                    maxLines = 1,
                                    modifier = Modifier.clickable { modeMenu = true },
                                )
                                val avail = modeAvailability(s.providerId ?: s.backend, s.operability, s.fullAccess, allowFullAccess)
                                DropdownMenu(expanded = modeMenu, onDismissRequest = { modeMenu = false }) {
                                    if (!avail.can) DropdownMenuItem(text = { Text(avail.why, style = MaterialTheme.typography.bodySmall) }, onClick = { modeMenu = false }, enabled = false)
                                    APPROVAL_MODES.forEach { m ->
                                        val enabled = avail.can && m.mode != mode && (m.mode != "all-access" || avail.allAccess)
                                        DropdownMenuItem(
                                            text = {
                                                Column {
                                                    Text(
                                                        (if (m.mode == mode) "✓ " else "") + m.label,
                                                        color = if (modeIsDanger(m.mode)) ownwardColors.Danger else MaterialTheme.colorScheme.onSurface,
                                                    )
                                                    Text(
                                                        if (m.mode == "all-access" && avail.can && !avail.allAccess) avail.allWhy else m.explain,
                                                        style = MaterialTheme.typography.labelSmall,
                                                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                                                    )
                                                }
                                            },
                                            onClick = { setMode(m.mode) },
                                            enabled = enabled,
                                        )
                                    }
                                }
                            }
                        }
                        if (label != null && s.approvalMode != null) Spacer(Modifier.width(12.dp))
                        label?.let {
                            Text(
                                it,
                                style = MaterialTheme.typography.labelSmall,
                                color = when (usageSeverity(providerUsage)) {
                                    2 -> ownwardColors.Danger
                                    1 -> ownwardColors.Warn
                                    else -> MaterialTheme.colorScheme.onSurfaceVariant
                                },
                                maxLines = 1,
                                textAlign = TextAlign.Center,
                            )
                        }
                    }
                }
                state?.let { PlanStrip(it.plan) }
                // Runner 不可达时服务端回 stale 快照——必须可见，否则对着过期数据以为 agent 在干活
                if (state?.stale == true) {
                    Text(
                        tr("⚠ 数据可能过期（Runner 不可达${state?.errorCode?.let { "：$it" } ?: ""}）", "⚠ Data may be stale (runner unreachable${state?.errorCode?.let { ": $it" } ?: ""})"),
                        style = MaterialTheme.typography.labelSmall,
                        color = MaterialTheme.colorScheme.error,
                        modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 2.dp),
                    )
                }
                ErrorBanner(error)
                ItemViewSwitch(view, { view = it }, processErrors = remember(state?.messages) { state?.messages?.count { it.isToolError() } ?: 0 })
            }
        },
        bottomBar = {
            // 输入框只在对话视图：结论 / 过程是看的，不是说的
            if (view == "chat") OwnwardComposer(
                input = input,
                onInput = { input = it },
                pendingImages = pendingImages,
                onRemoveImage = { uri -> pendingImages = pendingImages.filterNot { it.first == uri } },
                onPickImages = {
                    picker.launch(PickVisualMediaRequest(ActivityResultContracts.PickVisualMedia.ImageOnly))
                },
                canSend = !sending && state?.control == "ownward" && state?.operability != "read-only",
                busy = sending,
                running = state?.turn == "running",
                queued = state?.queued ?: emptyList(),
                onCancelQueued = { q ->
                    scope.launch {
                        // 撤不到（本轮刚结束、这条已经合并发出了）服务端回 409，原因必须让用户看见。
                        // 用 snackbar 而不是顶部的 ErrorBanner：轮询 2.5s 一轮、refresh 成功就把 error 清空，
                        // 挂在 error 上的提示活不过一次轮询，根本来不及读。
                        val failure = runCatching { client.devQueueRemove(taskId, q.id) }.exceptionOrNull()
                        refresh()
                        if (failure != null) snackbar.showSnackbar(failure.message ?: tr("撤回失败", "Withdraw failed"))
                    }
                },
                controlHint = when {
                    state?.operability == "read-only" -> tr("会话已归档（只读）", "Session archived (read-only)")
                    state?.control == "observing" -> tr("只旁观：输入权已释放", "Observing only: input released")
                    state?.control == "external" -> tr("输入权在桌面终端（由其他端驱动）", "Input is held by the desktop terminal (driven elsewhere)")
                    else -> null
                },
                // 释放过的会话可以在手机上直接接管回来（external 是别的端在驱动，和 web 一样不提供抢夺）
                controlAction = if (state?.control == "observing" && state?.operability != "read-only")
                    tr("接管输入", "Take over input") to { setControl("take") } else null,
                // 只有 claude 引擎会回报 slash_commands；codex 没有命令表就不开菜单（web/tasks.js 同款判断）
                commands = if (state?.backend == "claude") state?.commands ?: emptyList() else null,
                onSend = ::send,
                onInterrupt = {
                    scope.launch {
                        runCatching { client.devInterrupt(taskId) }.onFailure { error = it.message }
                        refresh()
                    }
                },
            )
        },
    ) { padding ->
        val panePadding = PaddingValues(top = padding.calculateTopPadding() + 8.dp, bottom = padding.calculateBottomPadding() + 8.dp)
        if (view == "conclusion") ConclusionPane(detail, detailError, panePadding)
        else if (view == "process") ProcessPane(state, client, panePadding)
        else LazyColumn(
            state = listState,
            reverseLayout = true,
            // reverseLayout 默认把不满一屏的内容堆在底部；Top 保持短对话顶对齐，只有滚动起点变成底部
            verticalArrangement = Arrangement.Top,
            modifier = Modifier.fillMaxSize().hazeContent(),
            contentPadding = PaddingValues(
                top = padding.calculateTopPadding() + 8.dp,
                bottom = padding.calculateBottomPadding() + 8.dp,
            ),
        ) {
            // reverseLayout：先写的在底部——审批卡最下、再是流式文本/进行中指示、消息倒序；
            // key 用正序下标 / requestId（服务端 Map 键，唯一），追加时旧项不换位
            val pending = state?.pending ?: emptyList()
            items(pending.size, key = { "perm-" + pending[pending.size - 1 - it].requestId }) { i ->
                val perm = pending[pending.size - 1 - i]
                DecisionCard(perm = perm, phase = phases[perm.requestId] ?: CardPhase.Idle) { choice, answer, remember ->
                    submitDecision(perm, choice, answer, remember)
                }
            }

            val partial = state?.partial ?: ""
            if (partial.isNotBlank()) {
                item(key = "partial") {
                    // agent 还在输出的这条同样长按可复制——复制已经吐出来的部分，不必等它写完
                    Box(
                        Modifier.fillMaxWidth()
                            .then(copyOnLongPress { partial })
                            .padding(horizontal = 16.dp, vertical = 8.dp)
                    ) {
                        MarkdownText(partial)
                    }
                }
            } else if (state?.turn == "running") {
                item(key = "running") {
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        modifier = Modifier.padding(horizontal = 16.dp, vertical = 8.dp),
                    ) {
                        ThinkingDots()
                        Text(
                            tr("agent 正在工作", "The agent is working"),
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                            modifier = Modifier.padding(start = 10.dp),
                        )
                    }
                }
            }

            // 连续工具调用折成一组（foldToolRuns）：一轮几十次 Edit/Bash 一条一行能把整屏铺满，
            // 而这段时间要看的只有「还在跑、第几步、有没有出错」。key 仍是正序下标——组的 key 是它的起点，
            // 尾部那组会一直长大但起点不动，追加时旧项不换位。
            val allMsgs = state?.messages.orEmpty()
            val omitted = state?.omitted ?: 0
            val dockHandlingQuestion = state?.turn == "running" && state?.pending?.any { it.kind == "question" || it.toolName == "AskUserQuestion" } == true
            val readOnlyAsk = state?.control != "ownward" || state?.operability == "read-only" || dockHandlingQuestion
            items(feed.size, key = { feed[feed.size - 1 - it].index }) { i ->
                val item = feed[feed.size - 1 - i]
                // i==0 就是流的末尾（reverseLayout 下的第一项）：本轮还在跑时，这组显示「正在执行」
                FeedRow(
                    item = item,
                    live = i == 0 && state?.turn == "running",
                    client = client,
                    allMsgs = allMsgs,
                    msgIndex = item.index - omitted,
                    readOnlyAsk = readOnlyAsk,
                    onSubmitAsk = if (readOnlyAsk) null else { text ->
                        try {
                            client.devSend(taskId, text, emptyList())
                            refresh()
                            true
                        } catch (e: Exception) {
                            if (e is kotlinx.coroutines.CancellationException) throw e
                            error = e.message
                            false
                        }
                    },
                )
            }
            // reverseLayout 下最后写的在最上面：服务端还省着更早的，就给一个「加载更早」
            if (omitted > 0) {
                item(key = "earlier") {
                    Box(Modifier.fillMaxWidth().padding(vertical = 8.dp), contentAlignment = Alignment.Center) {
                        TextButton(onClick = { msgTail += MSG_PAGE; scope.launch { refresh() } }) {
                            Text(tr("加载更早的 $omitted 条", "Load $omitted earlier"), style = MaterialTheme.typography.bodySmall)
                        }
                    }
                }
            }
        }
    }

    if (showInfo && state != null) {
        val s = state!!
        val clipboard = LocalClipboardManager.current
        ModalBottomSheet(onDismissRequest = { showInfo = false }) {
            Column(
                Modifier
                    .padding(horizontal = 24.dp)
                    .navigationBarsPadding()
                    .verticalScroll(rememberScrollState()),
            ) {
                val currentProvider = agentProvider(s)
                InfoRow("Provider", currentProvider)
                InfoRow(tr("模型", "Model"), s.model?.takeIf { it.isNotBlank() } ?: tr("Provider 默认", "Provider default"))
                InfoRow(tr("思考深度", "Thinking depth"), s.effort?.takeIf { it.isNotBlank() } ?: tr("Provider 默认", "Provider default"))
                InfoRow(tr("控制权", "Control"), when (s.control) {
                    "ownward" -> tr("ownward（可输入）", "ownward (can type)")
                    "external" -> tr("桌面终端", "Desktop terminal")
                    else -> tr("旁观（已释放输入权）", "Observing (input released)")
                })
                s.tokens?.let {
                    val total = it.total ?: ((it.input ?: 0) + (it.output ?: 0))
                    InfoRow("token", "%.1fk".format(total / 1000.0))
                }
                s.ctxTokens?.let { InfoRow(tr("上下文", "Context"), "%.1fk".format(it / 1000.0)) }
                InfoRow(tr("最近活动", "Last activity"), timeAgo(s.lastActivityAt))
                // 审批：三态档位（与头部胶囊同一套 modeAvailability）+ 本任务记住的规则 + 最近 10 条已决定
                Text(tr("审批", "Approvals"), style = MaterialTheme.typography.titleSmall, modifier = Modifier.padding(top = 16.dp))
                val avail = modeAvailability(s.providerId ?: s.backend, s.operability, s.fullAccess, allowFullAccess)
                Row(Modifier.padding(top = 8.dp), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    APPROVAL_MODES.forEach { m ->
                        val cur = (s.approvalMode ?: "ask") == m.mode
                        val enabled = avail.can && !cur && (m.mode != "all-access" || avail.allAccess)
                        if (cur) Button(onClick = {}, enabled = true) { Text(m.label) }
                        else OutlinedButton(onClick = { setMode(m.mode) }, enabled = enabled) {
                            Text(m.label, color = if (modeIsDanger(m.mode) && enabled) ownwardColors.Danger else androidx.compose.ui.graphics.Color.Unspecified)
                        }
                    }
                }
                Text(
                    if (!avail.can) avail.why else APPROVAL_MODES.firstOrNull { it.mode == (s.approvalMode ?: "ask") }?.explain.orEmpty(),
                    style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.padding(top = 4.dp),
                )
                ApprovalInfoSection(infoRules, infoDecided, onRevoke = { r ->
                    scope.launch {
                        val f = runCatching { client.approvalRevoke(r.id) }.exceptionOrNull()
                        loadInfo()
                        snackbar.showSnackbar(f?.message ?: tr("已撤销", "Revoked"))
                    }
                })
                Text(tr("会话配置", "Session settings"), style = MaterialTheme.typography.titleSmall, modifier = Modifier.padding(top = 16.dp))
                val handoffBlock = handoffBlockReason(s)
                Row(Modifier.padding(top = 8.dp), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    listOf("claude", "codex", "codebuddy", "agy").forEach { provider ->
                        val selectProvider = {
                            handoffProvider = provider
                            if (provider == currentProvider) {
                                handoffModel = s.model.orEmpty()
                                handoffEffort = s.effort.orEmpty()
                            } else {
                                handoffModel = workProviderHandoffModel(provider)
                                handoffEffort = workProviderDefaultEffort(provider, handoffModel)
                            }
                            handoffError = null
                        }
                        val content = @Composable { Text(provider) }
                        if (handoffProvider == provider) Button(
                            enabled = handoffBlock == null && !switching,
                            onClick = selectProvider,
                            content = { content() },
                        ) else OutlinedButton(
                            enabled = handoffBlock == null && !switching,
                            onClick = selectProvider,
                            content = { content() },
                        )
                    }
                }
                val sameProvider = handoffProvider == currentProvider
                val modelOptions = buildList {
                    if (sameProvider && s.model.isNullOrBlank()) add("")
                    addAll(workProviderModels(handoffProvider, providers))
                    if (handoffModel.isNotBlank()) add(handoffModel)
                }.distinct()
                SessionConfigPicker(
                    label = tr("模型", "Model"),
                    value = handoffModel,
                    options = modelOptions,
                    emptyLabel = tr("Provider 默认", "Provider default"),
                    onSelect = {
                        handoffModel = it
                        if (!(sameProvider && handoffEffort.isBlank())) {
                            handoffEffort = handoffEffort.takeIf { value -> value in workProviderEfforts(handoffProvider, it) }
                                ?: workProviderDefaultEffort(handoffProvider, it)
                        }
                        handoffError = null
                    },
                )
                val allowedEfforts = workProviderEfforts(handoffProvider, handoffModel)
                val effortOptions = buildList {
                    if (sameProvider && s.effort.isNullOrBlank()) add("")
                    if (handoffEffort.isNotBlank() && handoffEffort !in allowedEfforts) add(handoffEffort)
                    addAll(allowedEfforts)
                }
                SessionConfigPicker(
                    label = tr("思考深度", "Thinking depth"),
                    value = handoffEffort,
                    options = effortOptions,
                    emptyLabel = tr("Provider 默认", "Provider default"),
                    onSelect = { handoffEffort = it; handoffError = null },
                )
                val configNoop = sessionConfigIsNoop(
                    currentProvider, s.model.orEmpty(), s.effort.orEmpty(),
                    handoffProvider, handoffModel, handoffEffort,
                )
                val configValid = handoffProvider.isNotBlank() &&
                    workProviderSelectionIsValid(handoffProvider, handoffModel, handoffEffort, allowOmitted = sameProvider)
                Button(
                    enabled = handoffBlock == null && !switching && configValid && !configNoop,
                    onClick = {
                        confirmUnknownHandoff = false
                        handoffError = null
                        handoffTarget = handoffProvider
                    },
                    modifier = Modifier.fillMaxWidth().padding(top = 8.dp),
                ) { Text(if (sameProvider) tr("应用配置", "Apply settings") else tr("切换引擎并应用", "Switch engine and apply")) }
                if (handoffBlock != null) {
                    Text(
                        handoffBlock,
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                        modifier = Modifier.padding(top = 4.dp),
                    )
                }
                if (configNoop && handoffBlock == null) {
                    Text(
                        tr("请选择不同的模型、思考深度或 Provider", "Choose a different model, thinking depth or provider"),
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                        modifier = Modifier.padding(top = 4.dp),
                    )
                }
                handoffError?.let {
                    Text(
                        it,
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.error,
                        modifier = Modifier.padding(top = 4.dp),
                    )
                }
                // 接管租约切换（web detailHead 同款）：ownward → 可释放给桌面终端；observing → 接管回手机
                if (s.operability != "read-only") {
                    Row(Modifier.padding(top = 8.dp), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        when (s.control) {
                            "ownward" -> OutlinedButton(onClick = { showInfo = false; setControl("release") }) { Text(tr("释放输入权", "Release input")) }
                            "observing" -> Button(onClick = { showInfo = false; setControl("take") }) { Text(tr("接管输入", "Take over input")) }
                        }
                    }
                }
                // 释放后在别的终端续聊的命令（服务端按 nativeRef 拼好），复制到剪贴板方便发给 Mac
                // 会话谱系：接力链上每个引擎的原生会话 ID + 恢复命令（服务端拼好，这里只展示/复制）；没有 ref 的如实说
                if (s.lineage.isNotEmpty()) {
                    Text(tr("会话谱系与恢复命令", "Session lineage and resume commands"), style = MaterialTheme.typography.titleSmall, modifier = Modifier.padding(top = 16.dp))
                    s.lineage.forEach { entry ->
                        val rows: List<Triple<String, String?, String?>> =
                            entry.previousRefs.map { Triple<String, String?, String?>(tr("已被 /new 换掉", "Replaced by /new"), it.nativeRef, it.resume?.cmd) } +
                                listOf(Triple<String, String?, String?>(if (entry.current) tr("当前", "Current") else tr("已接力${entry.reason?.let { "：$it" } ?: ""}", "Handed off${entry.reason?.let { ": $it" } ?: ""}"), entry.nativeRef, entry.resume?.cmd))
                        rows.forEach { (label, ref, cmd) ->
                                Text(
                                    tr("${entry.providerId} · $label · 模型 ${entry.model?.takeIf { it.isNotBlank() } ?: "默认"} · 深度 ${entry.effort?.takeIf { it.isNotBlank() } ?: "默认"}", "${entry.providerId} · $label · model ${entry.model?.takeIf { it.isNotBlank() } ?: "default"} · depth ${entry.effort?.takeIf { it.isNotBlank() } ?: "default"}"),
                                    style = MaterialTheme.typography.labelSmall,
                                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                                    modifier = Modifier.padding(top = 8.dp, bottom = 4.dp),
                                )
                                if (ref.isNullOrBlank() || cmd.isNullOrBlank()) {
                                    Text(tr("尚无原生会话 ID", "No native session ID yet"), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                                } else {
                                    Surface(shape = MaterialTheme.shapes.small, color = MaterialTheme.colorScheme.surfaceVariant) {
                                        Row(Modifier.padding(start = 12.dp), verticalAlignment = Alignment.CenterVertically) {
                                            Text(
                                                cmd, style = MaterialTheme.typography.bodySmall, fontFamily = FontFamily.Monospace,
                                                maxLines = 2, modifier = Modifier.weight(1f),
                                            )
                                            TextButton(onClick = { clipboard.setText(AnnotatedString(cmd)) }) { Text(tr("复制", "Copy")) }
                                        }
                                    }
                                }
                            }
                    }
                }
                val cmd = s.resume?.cmd?.takeIf { it.isNotBlank() && s.control == "observing" }
                if (cmd != null) {
                    Text(
                        tr("在其他终端继续：", "Continue in another terminal:"), style = MaterialTheme.typography.labelSmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                        modifier = Modifier.padding(top = 12.dp, bottom = 4.dp),
                    )
                    Surface(shape = MaterialTheme.shapes.small, color = MaterialTheme.colorScheme.surfaceVariant) {
                        Row(Modifier.padding(start = 12.dp), verticalAlignment = Alignment.CenterVertically) {
                            Text(
                                cmd, style = MaterialTheme.typography.bodySmall, fontFamily = FontFamily.Monospace,
                                modifier = Modifier.weight(1f),
                            )
                            TextButton(onClick = { clipboard.setText(AnnotatedString(cmd)) }) { Text(tr("复制", "Copy")) }
                        }
                    }
                }
                Spacer(Modifier.height(24.dp))
            }
        }
    }

    val currentEngineState = state
    if (showEngineSheet && currentEngineState != null) {
        EngineTupleSheet(
            client = client,
            mode = EngineSheetMode.Session(
                taskId = taskId,
                state = currentEngineState,
                onApplied = { scope.launch { refresh() } },
            ),
            onDismiss = { showEngineSheet = false },
        )
    }

    handoffTarget?.let { target ->
        AlertDialog(
            onDismissRequest = { if (!switching) { handoffTarget = null; confirmUnknownHandoff = false } },
            title = { Text(if (confirmUnknownHandoff) tr("确认未知副作用后切换？", "Switch after confirming unknown side effects?") else if (target == state?.let(::agentProvider)) tr("应用会话配置？", "Apply session settings?") else tr("切换到 $target？", "Switch to $target?")) },
            text = {
                Text(if (confirmUnknownHandoff)
                    tr("旧 Run 的执行结果未知，可能已经产生文件或命令副作用。继续接力不会重放旧命令，请先核对工作区状态。", "The old run's result is unknown and may already have changed files or run commands. Handing off won't replay old commands; check the workspace first.")
                else if (target == state?.let(::agentProvider)) tr("当前会话的有界历史会保留，新的模型和思考深度从下一轮生效。", "The session's bounded history is kept; the new model and thinking depth apply from the next turn.")
                else tr("当前会话的有界历史会保留，新引擎将接力继续这个任务。", "The session's bounded history is kept; the new engine continues this task."))
            },
            dismissButton = { TextButton(enabled = !switching, onClick = { handoffTarget = null; confirmUnknownHandoff = false }) { Text(tr("取消", "Cancel")) } },
            confirmButton = {
                Button(enabled = !switching, onClick = {
                    switching = true
                    scope.launch {
                        try {
                            val currentProvider = state?.let(::agentProvider).orEmpty()
                            if (sessionConfigIsNoop(
                                    currentProvider, state?.model.orEmpty(), state?.effort.orEmpty(),
                                    target, handoffModel, handoffEffort,
                                )) {
                                handoffTarget = null
                                handoffError = tr("配置没有变化", "Nothing changed")
                                return@launch
                            }
                            if (!workProviderSelectionIsValid(
                                    target, handoffModel, handoffEffort,
                                    allowOmitted = target == currentProvider,
                                )) {
                                handoffTarget = null
                                handoffError = tr("所选模型不支持这个思考深度", "The selected model doesn't support this thinking depth")
                                return@launch
                            }
                            client.devHandoff(
                                id = taskId,
                                providerId = target,
                                confirmUnknownOutcome = confirmUnknownHandoff,
                                model = handoffModel,
                                effort = handoffEffort,
                                reason = if (target == currentProvider) "manual-reconfigure" else "manual-handoff",
                            )
                            handoffTarget = null
                            confirmUnknownHandoff = false
                            showInfo = false
                            refresh()
                        } catch (e: Exception) {
                            if (needsUnknownHandoffConfirmation(e)) {
                                confirmUnknownHandoff = true
                            } else {
                                handoffTarget = null
                                handoffError = e.message ?: tr("应用配置失败", "Failed to apply settings")
                            }
                        } finally {
                            switching = false
                        }
                    }
                }) { Text(if (switching) tr("切换中…", "Switching…") else if (confirmUnknownHandoff) tr("理解风险，继续", "I understand the risk, continue") else tr("确认切换", "Confirm switch")) }
            },
        )
    }
}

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

/** 标题栏副标题：引擎 · 模型 · 深度（空值写「默认」，别把三段里的某一段悄悄省掉） */
fun sessionIdentityLabel(state: AgentState): String =
    tr("${agentProvider(state)} · ${state.model?.takeIf { it.isNotBlank() } ?: "默认模型"} · ${state.effort?.takeIf { it.isNotBlank() } ?: "默认深度"}", "${agentProvider(state)} · ${state.model?.takeIf { it.isNotBlank() } ?: "default model"} · ${state.effort?.takeIf { it.isNotBlank() } ?: "default depth"}")

/** 额度一行：按会话引擎取对应家的窗口，写法对齐 web 头部 / statusline 的「5h 46%(3h10m)」——
 *  括号里是距重置时间。拿不到返回 null（不画），空着比错数字好 */
fun usageLabel(usage: ProviderUsage?, now: Long = System.currentTimeMillis()): String? {
    val windows = usage?.windows?.takeIf { it.isNotEmpty() } ?: return null
    return tr("额度 ", "Quota ") + windows.joinToString(" · ") { w ->
        val eta = usageEta(w.resetsAt, now)
        "${w.label} ${Math.round(w.percent)}%" + (if (eta.isEmpty()) "" else "($eta)")
    }
}

/** 距重置：2d2h / 3h10m / 45m；已过期或解析不了给空串（服务端出口是标准 ISO，带不带毫秒都可能） */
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

@Composable
private fun SessionConfigPicker(
    label: String,
    value: String,
    options: List<String>,
    emptyLabel: String,
    onSelect: (String) -> Unit,
) {
    var expanded by remember { mutableStateOf(false) }
    Box(Modifier.fillMaxWidth().padding(top = 8.dp)) {
        Surface(
            shape = MaterialTheme.shapes.medium,
            color = MaterialTheme.colorScheme.surfaceVariant,
            modifier = Modifier.fillMaxWidth().clickable { expanded = true },
        ) {
            Row(Modifier.padding(horizontal = 12.dp, vertical = 10.dp), verticalAlignment = Alignment.CenterVertically) {
                Text(label, style = MaterialTheme.typography.bodyMedium)
                Spacer(Modifier.weight(1f))
                Text(value.ifBlank { emptyLabel }, style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.primary)
                Icon(Icons.Filled.ArrowDropDown, null, modifier = Modifier.size(20.dp))
            }
        }
        DropdownMenu(expanded = expanded, onDismissRequest = { expanded = false }) {
            options.distinct().forEach { option ->
                DropdownMenuItem(
                    text = { Text(option.ifBlank { emptyLabel }) },
                    onClick = { onSelect(option); expanded = false },
                )
            }
        }
    }
}

@Composable
private fun InfoRow(label: String, value: String) {
    Row(Modifier.fillMaxWidth().padding(vertical = 6.dp)) {
        Text(label, style = MaterialTheme.typography.bodyMedium,
            color = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.width(80.dp))
        Text(value, style = MaterialTheme.typography.bodyMedium)
    }
}
