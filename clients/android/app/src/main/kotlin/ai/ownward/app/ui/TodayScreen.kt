package ai.ownward.app.ui

import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.material3.minimumInteractiveComponentSize
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.semantics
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
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBars
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.KeyboardArrowRight
import androidx.compose.material.icons.filled.KeyboardArrowDown
import androidx.compose.material.icons.filled.Settings
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBar
import androidx.compose.material3.TopAppBarDefaults
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import ai.ownward.app.data.Action
import ai.ownward.app.data.AttentionItem
import ai.ownward.app.data.GoalsSummary
import ai.ownward.app.data.StewardInfo
import ai.ownward.app.data.Meeting
import ai.ownward.app.data.OwnwardClient
import ai.ownward.app.data.WorkSnapshotOrder
import ai.ownward.app.data.WorkItemsPayload
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.material3.Tab
import androidx.compose.material3.PrimaryTabRow
import ai.ownward.app.data.ReportDraftDetail
import ai.ownward.app.data.ReportDraftSummary
import ai.ownward.app.data.ShiftJobItem
import ai.ownward.app.ui.theme.LocalOwnwardColors
import ai.ownward.app.ui.theme.ownwardColors
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.launch
import androidx.compose.runtime.LaunchedEffect
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive

private class TodayState {
    var actions by mutableStateOf<List<Action>>(emptyList())
    var attention by mutableStateOf<List<AttentionItem>>(emptyList())
    var errors by mutableStateOf<Map<String, String>>(emptyMap())
    var meetings by mutableStateOf<List<Meeting>>(emptyList())
    var goals by mutableStateOf<GoalsSummary?>(null)
    var stewards by mutableStateOf<List<StewardInfo>>(emptyList())
    var timezone by mutableStateOf<String?>(null)
    var refreshing by mutableStateOf(false)
    var offline by mutableStateOf(false)
    var error by mutableStateOf<String?>(null)
    var loadedOnce by mutableStateOf(false)
    var draftLoadFailed by mutableStateOf(false)
    var draftsLoaded by mutableStateOf(false)
    var snapshot by mutableStateOf<WorkItemsPayload?>(null)
    var boardFailed by mutableStateOf(false)
    val workItems get() = snapshot?.items.orEmpty()
    var shifts by mutableStateOf<List<ShiftJobItem>>(emptyList())
    var reportDrafts by mutableStateOf<List<ReportDraftSummary>>(emptyList())
    var busyShiftIds by mutableStateOf(setOf<String>())
    var shiftsExpanded by mutableStateOf(false)
    var prsExpanded by mutableStateOf(false)
    var dismissingPrIds by mutableStateOf(setOf<String>())
    var activeDraft by mutableStateOf<ReportDraftDetail?>(null)
    var busyDraftIds by mutableStateOf(setOf<String>())
    var draftBusy by mutableStateOf(false)
    var draftEditMode by mutableStateOf(false)
    var draftEditText by mutableStateOf("")
    var draftFeedback by mutableStateOf<String?>(null)
    var draftFeedbackIsError by mutableStateOf(false)
}

/**
 * V4「今日」：页头问候 + 「N 件待办」（口径 = web TodayPage 主栏计数，todayPendingCount），
 * 区块：会议条 → 需要关注 → 待审草稿 → 行动卡 → 定时任务 → 本周目标 → 项目健康。
 */
@OptIn(ExperimentalMaterial3Api::class, ExperimentalLayoutApi::class)
@Composable
fun TodayScreen(
    client: OwnwardClient,
    onOpenTask: (String) -> Unit,
    onOpenSettings: () -> Unit,
    approvalCenter: ApprovalCenter,
    initialDraftKey: String? = null,
    onDraftConsumed: () -> Unit = {},
    bridgedActionIds: Set<String> = emptySet(),
) {
    val st = remember(client) { TodayState() }
    var showBoard by rememberSaveable { mutableStateOf(false) }
    val workOrder = remember(client) { WorkSnapshotOrder(polling = true) }
    val scope = rememberCoroutineScope()
    val uriHandler = LocalUriHandler.current

    fun openDraft(jobId: String, date: String) {
        scope.launch {
            st.draftBusy = true
            try {
                val r = runCatching { client.reportDraft(jobId, date) }.getOrNull()
                if (r?.ok == true && r.draft != null) {
                    st.activeDraft = r.draft
                    st.draftEditMode = false
                    st.draftEditText = r.draft.content
                    st.draftFeedback = null
                    st.draftFeedbackIsError = false
                } else {
                    st.draftFeedback = r?.msg?.ifBlank { null } ?: tr("找不到该草稿", "Draft not found")
                    st.draftFeedbackIsError = true
                }
            } finally {
                st.draftBusy = false
            }
        }
    }

    LaunchedEffect(initialDraftKey) {
        val key = initialDraftKey?.trim() ?: return@LaunchedEffect
        showBoard = false
        val idx = key.lastIndexOf(':')
        if (idx > 0) {
            openDraft(key.substring(0, idx), key.substring(idx + 1))
        }
        onDraftConsumed()
    }

    suspend fun refreshBoard() {
        val request = workOrder.beginRequest()
        val data = runCatching { client.workItems() }.onFailure {
            if (it is kotlinx.coroutines.CancellationException) throw it
        }.getOrNull()
        if (data == null) {
            if (workOrder.isCurrent(request)) st.boardFailed = true
            return
        }
        when (workOrder.receive(data, request)) {
            WorkSnapshotOrder.Result.APPLY -> { st.snapshot = data; st.boardFailed = false }
            WorkSnapshotOrder.Result.UNCHANGED -> st.boardFailed = false
            else -> Unit
        }
    }
    if (showBoard) Poller(key = "today-board") {
        refreshBoard()
        5_000L
    }

    // 锦上添花的两块：取不到就安静地不显示（同 web today/store）
    suspend fun refreshSide() = coroutineScope {
        val g = async { runCatching { client.goals() }.getOrNull() }
        val s = async { runCatching { client.stewards().stewards }.getOrNull() }
        val tz = async { runCatching { client.state().timezone }.getOrNull() }
        if (!showBoard) launch { refreshBoard() }
        val sh = async { runCatching { client.shifts() }.getOrNull() }
        val dr = async { runCatching { client.reportDrafts() }.getOrNull() }
        st.goals = g.await()?.takeIf { it.goals.isNotEmpty() }
        st.stewards = s.await().orEmpty()
        tz.await()?.let { st.timezone = it }
        sh.await()?.takeIf { it.ok }?.let { st.shifts = it.shifts }
        val drafts = dr.await()?.takeIf { it.ok }
        if (drafts != null) st.reportDrafts = drafts.drafts
        st.draftLoadFailed = drafts == null
        st.draftsLoaded = true
    }

    suspend fun refresh() = coroutineScope {
        val errs = mutableMapOf<String, String>()
        val actionsDef = async { runCatching { client.actions() } }
        val attentionDef = async { runCatching { client.attention() } }
        val actionsRes = actionsDef.await()
        val attentionRes = attentionDef.await()
        if (actionsRes.isFailure && attentionRes.isFailure) {
            st.error = actionsRes.exceptionOrNull()?.message ?: tr("加载失败", "Failed to load")
            st.offline = true
            st.loadedOnce = true
            return@coroutineScope
        }
        st.actions = actionsRes.getOrElse { errs["actions"] = it.message ?: tr("加载失败", "Failed to load"); emptyList() }
        st.attention = attentionRes.getOrElse { errs["attention"] = it.message ?: tr("加载失败", "Failed to load"); emptyList() }
        st.errors = errs
        st.error = null
        st.offline = false
        st.loadedOnce = true
    }

    // 会议单独拉：lark-cli 可能要 30s，别拖住主刷新
    Poller(key = "inbox-meetings") {
        runCatching { st.meetings = client.calendarToday() }
        300_000L
    }
    Poller(key = "today") {
        refresh()
        refreshSide()
        60_000L
    }
    // SSE：inbox = 行动项变了；feed = 来了新通知（多半跟着一张行动卡）。连发时只刷一次
    LaunchedEffect(Unit) {
        while (isActive) {
            try {
                client.events().collect { (ev, _) ->
                    if (ev == "inbox" || ev == "feed") {
                        delay(250)
                        refresh()
                        refreshSide()
                    }
                }
            } catch (e: Exception) {
                delay(3000)
            }
        }
    }

    Scaffold(
        containerColor = MaterialTheme.colorScheme.background,
        contentWindowInsets = WindowInsets.statusBars,
        topBar = {
            Column {
                TopAppBar(
                    title = { Text(tr("今日", "Today"), fontWeight = FontWeight.Bold) },
                    modifier = Modifier.glassBar(),
                    colors = TopAppBarDefaults.topAppBarColors(containerColor = Color.Transparent),
                    actions = {
                        IconButton(onClick = onOpenSettings) {
                            Icon(Icons.Filled.Settings, tr("设置", "Settings"))
                        }
                    },
                )
                PrimaryTabRow(selectedTabIndex = if (showBoard) 1 else 0) {
                    Tab(selected = !showBoard, onClick = { showBoard = false }, text = { Text(tr("总览", "Overview")) })
                    Tab(selected = showBoard, onClick = { showBoard = true }, text = { Text(tr("会话看板", "Chat board")) })
                }
            }
        },
    ) { padding ->
        androidx.compose.material3.pulltorefresh.PullToRefreshBox(
            isRefreshing = st.refreshing,
            onRefresh = {
                scope.launch {
                    st.refreshing = true
                    try {
                        if (showBoard) { refreshBoard(); approvalCenter.tick() }
                        else { refresh(); refreshSide() }
                    } finally { st.refreshing = false }
                }
            },
            modifier = Modifier.fillMaxSize().padding(top = padding.calculateTopPadding()),
        ) {
        if (showBoard) {
            SessionBoard(st.snapshot, st.boardFailed, st.timezone, approvalCenter, onOpenTask, ::refreshBoard)
            return@PullToRefreshBox
        }
        LazyColumn(
            Modifier.fillMaxSize().hazeContent(),
            contentPadding = PaddingValues(
                top = 4.dp,
                bottom = LocalBottomBarPadding.current + 16.dp,
            ),
        ) {
            val visibleActions = todayActions(st.actions, bridgedActionIds)
            item(key = "today-summary") {
                TodaySummary(
                    count = todayPendingCount(visibleActions, st.attention, st.reportDrafts.count { it.status == "pending" }),
                    loaded = st.loadedOnce && st.draftsLoaded,
                    failed = st.offline || st.errors.isNotEmpty() || st.draftLoadFailed,
                    timezone = st.timezone,
                )
            }
            item { ErrorBanner(st.error) }
            if (st.activeDraft == null && !st.draftFeedback.isNullOrBlank()) {
                item(key = "draft-feedback") {
                    val fbColor = if (st.draftFeedbackIsError) ownwardColors.Warn else MaterialTheme.colorScheme.primary
                    Surface(
                        shape = RoundedCornerShape(10.dp),
                        color = fbColor.copy(alpha = 0.14f),
                        modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 4.dp),
                    ) {
                        Row(
                            verticalAlignment = Alignment.CenterVertically,
                            modifier = Modifier.padding(horizontal = 12.dp, vertical = 6.dp),
                        ) {
                            Text(
                                st.draftFeedback.orEmpty(),
                                style = MaterialTheme.typography.bodySmall,
                                color = fbColor,
                                modifier = Modifier.weight(1f),
                            )
                            TextButton(onClick = { st.draftFeedback = null; st.draftFeedbackIsError = false }) {
                                Text(tr("知道了", "Dismiss"), style = MaterialTheme.typography.labelSmall)
                            }
                        }
                    }
                }
            }

            if (st.meetings.isNotEmpty()) item { MeetingStrip(st.meetings) }

            // 1. agent 状态 (Attention)
            val showAttentionError = st.errors.containsKey("attention")
            val attention = st.attention
            if (attention.isNotEmpty() || showAttentionError) {
                item { SectionHeader(tr("需要关注", "Needs attention")) }
                if (showAttentionError) {
                    item { SectionErrorRow(st.errors["attention"] ?: "") }
                }
                items(attention.size, key = { i -> "attention-" + attention[i].taskId }) { i ->
                    AttentionRow(attention[i], onOpenTask)
                }
            }

            // 2. 待你审的草稿（如日会周表草稿：预览、编辑、人工确认写入）
            if (st.draftLoadFailed) {
                item(key = "drafts-error") {
                    SectionErrorRow(tr("待审草稿加载失败，下拉重试", "Drafts couldn't be loaded. Pull to retry."))
                }
            }
            if (st.reportDrafts.isNotEmpty()) {
                item(key = "hdr-report-drafts") {
                    SectionHeader(tr("待审草稿 · ${st.reportDrafts.size}", "Drafts to review · ${st.reportDrafts.size}"))
                }
                items(st.reportDrafts.size, key = { i -> "rd-" + st.reportDrafts[i].id }) { i ->
                    val d = st.reportDrafts[i]
                    val draftKey = "${d.jobId}:${d.date}"
                    val writingNow = draftKey in st.busyDraftIds
                    val hasErr = !d.lastError.isNullOrBlank()
                    val statusColor = when {
                        d.status == "writing" -> MaterialTheme.colorScheme.primary
                        hasErr -> ownwardColors.Danger
                        else -> ownwardColors.Warn
                    }
                    Surface(
                        shape = RoundedCornerShape(12.dp),
                        color = ownwardColors.Surface1,
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(horizontal = 16.dp, vertical = 3.dp)
                            .clickable { openDraft(d.jobId, d.date) },
                    ) {
                        Column(Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                            Row(verticalAlignment = Alignment.CenterVertically) {
                                Box(Modifier.size(8.dp).background(statusColor, CircleShape))
                                Spacer(Modifier.width(8.dp))
                                Text(d.title, style = MaterialTheme.typography.bodySmall, fontWeight = FontWeight.SemiBold, modifier = Modifier.weight(1f))
                                Text(
                                    when {
                                        d.status == "writing" -> tr("写入中…", "Writing…")
                                        hasErr -> tr("写入失败", "Write failed")
                                        else -> tr("待审", "Pending")
                                    },
                                    style = MaterialTheme.typography.labelSmall,
                                    color = statusColor,
                                )
                            }
                            if (hasErr) {
                                Text(
                                    d.lastError.orEmpty(),
                                    style = MaterialTheme.typography.labelSmall,
                                    color = ownwardColors.Danger,
                                    modifier = Modifier.padding(start = 16.dp),
                                )
                            }
                            val sub = listOfNotNull(d.diffSummary.takeIf { it.isNotBlank() }, d.roleName?.takeIf { it.isNotBlank() }).joinToString(" · ")
                            if (sub.isNotEmpty()) {
                                Text(sub, style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.padding(start = 16.dp))
                            }
                            if (d.preview.isNotBlank()) {
                                Text(
                                    d.preview,
                                    style = MaterialTheme.typography.bodySmall,
                                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                                    maxLines = 3,
                                    overflow = TextOverflow.Ellipsis,
                                    modifier = Modifier.padding(start = 16.dp),
                                )
                            }
                            FlowRow(Modifier.padding(start = 8.dp), horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                                if (d.status != "writing") {
                                    TextButton(
                                        enabled = !writingNow,
                                        onClick = {
                                            st.busyDraftIds = st.busyDraftIds + draftKey
                                            scope.launch {
                                                try {
                                                    val r = runCatching { client.approveReportDraft(d.jobId, d.date) }.getOrNull()
                                                    if (r?.ok == true) {
                                                        st.draftFeedback = r.msg.ifBlank { tr("已开始写入飞书，完成后自动收口", "Writing to Feishu; will auto-complete when done") }
                                                        st.draftFeedbackIsError = false
                                                        refreshSide()
                                                    } else {
                                                        st.draftFeedback = r?.msg?.ifBlank { null } ?: tr("派发失败", "Dispatch failed")
                                                        st.draftFeedbackIsError = true
                                                    }
                                                } finally {
                                                    st.busyDraftIds = st.busyDraftIds - draftKey
                                                }
                                            }
                                        },
                                    ) {
                                        Text(
                                            when {
                                                writingNow -> tr("写入中…", "Writing…")
                                                hasErr -> tr("重试写入飞书", "Retry Feishu write")
                                                else -> tr("写入飞书", "Write to Feishu")
                                            },
                                            style = MaterialTheme.typography.labelSmall,
                                            fontWeight = FontWeight.SemiBold,
                                        )
                                    }
                                }
                                TextButton(onClick = { openDraft(d.jobId, d.date) }) {
                                    Text(tr("看草稿", "View draft"), style = MaterialTheme.typography.labelSmall, fontWeight = if (d.status == "writing") FontWeight.SemiBold else FontWeight.Normal)
                                }
                                d.docUrl?.takeIf { it.startsWith("http") }?.let { url ->
                                    TextButton(onClick = { runCatching { uriHandler.openUri(url) } }) {
                                        Text(tr("打开原文档", "Open doc"), style = MaterialTheme.typography.labelSmall)
                                    }
                                }
                                if (!d.writeTaskId.isNullOrBlank() && (d.status == "writing" || hasErr)) {
                                    TextButton(onClick = { onOpenTask(d.writeTaskId) }) {
                                        Text(tr("查看写入任务", "View write task"), style = MaterialTheme.typography.labelSmall)
                                    }
                                } else if (!d.sourceTaskId.isNullOrBlank()) {
                                    TextButton(onClick = { onOpenTask(d.sourceTaskId) }) {
                                        Text(tr("生成记录", "Source run"), style = MaterialTheme.typography.labelSmall)
                                    }
                                }
                            }
                        }
                    }
                }
            }

            // 3. 行动卡 (Actions)
            val showActionsError = st.errors.containsKey("actions")
            val actions = visibleActions
            if (actions.isNotEmpty() || showActionsError) {
                item { SectionHeader(tr("待处理", "To do")) }
                if (showActionsError) {
                    item { SectionErrorRow(st.errors["actions"] ?: "") }
                }
                items(actions.size, key = { i -> "action-" + actions[i].id }) { i ->
                    ActionCard(actions[i], client, onOpenTask) {
                        st.actions = st.actions.filter { it.id != actions[i].id }
                        scope.launch { refresh() }
                    }
                }
            }

            // 4. 定时任务（仅展示当前生效 enabled=true 的 Shift，明确完成情况并支持点击进入最近一次执行记录）
            val activeShifts = st.shifts.filter { it.enabled }
            if (activeShifts.isNotEmpty()) {
                item(key = "hdr-shifts") {
                    SectionHeader(tr("定时任务 · ${activeShifts.size}", "Scheduled tasks · ${activeShifts.size}"))
                }
                val shownShifts = if (st.shiftsExpanded) activeShifts else activeShifts.take(3)
                items(shownShifts.size, key = { i -> "sh-" + shownShifts[i].id }) { i ->
                    val sh = shownShifts[i]
                    val busy = sh.id in st.busyShiftIds
                    val latestRun = sh.recentRuns.lastOrNull()
                    val latestTaskId = sh.state.runningTaskId?.takeIf { it.isNotBlank() }
                        ?: sh.recentRuns.lastOrNull { !it.taskId.isNullOrBlank() }?.taskId
                    val isRunning = sh.state.runningAtMs != null || !sh.state.runningTaskId.isNullOrBlank() || latestRun?.status == "running"
                    val hasError = !isRunning && (sh.state.lastStatus == "error" || latestRun?.status == "error" || !sh.state.lastError.isNullOrBlank())
                    val nowMs = System.currentTimeMillis()
                    val lastAt = sh.state.lastRunAtMs?.takeIf { it > 0 } ?: 0L
                    val ranToday = lastAt > 0L && (nowMs - lastAt) < 86_400_000L && workTimeLabel(lastAt, nowMs, st.timezone).let { !it.contains("-") }
                    val dotColor = when {
                        isRunning -> MaterialTheme.colorScheme.primary
                        hasError -> ownwardColors.Danger
                        lastAt > 0L -> ownwardColors.Success
                        else -> MaterialTheme.colorScheme.onSurfaceVariant.copy(alpha = 0.45f)
                    }
                    val statusText = when {
                        isRunning -> tr("运行中", "Running")
                        hasError -> tr("执行失败", "Failed")
                        ranToday -> tr("今日已完成", "Done today")
                        lastAt > 0L -> tr("上次成功", "Last succeeded")
                        else -> tr("待运行", "Not run yet")
                    }
                    val statusColor = when {
                        isRunning -> MaterialTheme.colorScheme.primary
                        hasError -> ownwardColors.Danger
                        ranToday -> ownwardColors.Success
                        else -> MaterialTheme.colorScheme.onSurfaceVariant
                    }
                    val name = sh.name.ifEmpty { sh.id }
                    val sched = formatShiftSchedule(sh)
                    val lastLbl = lastAt.takeIf { it > 0L }?.let {
                        tr("上次 ${workTimeLabel(it, nowMs, st.timezone)}", "Last ${workTimeLabel(it, nowMs, st.timezone)}")
                    }.orEmpty()
                    val summaryLine = when {
                        hasError -> (sh.state.lastError ?: latestRun?.error ?: tr("执行异常", "Execution error")).trim()
                        !latestRun?.summary.isNullOrBlank() -> latestRun!!.summary!!.lineSequence()
                            .map { it.replace(Regex("^\\s*(?:#{1,6}\\s+|[-*•]\\s+|\\d+\\.\\s+|>\\s*)+"), "").replace(Regex("[*_`~]"), "").trim() }
                            .firstOrNull { it.isNotEmpty() }.orEmpty()
                        else -> ""
                    }

                    Surface(
                        shape = RoundedCornerShape(12.dp),
                        color = ownwardColors.Surface1,
                        modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 3.dp).let { m ->
                            if (!latestTaskId.isNullOrBlank()) m.clickable { onOpenTask(latestTaskId) } else m
                        },
                    ) {
                        Column(Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(5.dp)) {
                            Row(verticalAlignment = Alignment.CenterVertically) {
                                Box(Modifier.size(8.dp).background(dotColor, CircleShape))
                                Spacer(Modifier.width(8.dp))
                                Text(
                                    name,
                                    style = MaterialTheme.typography.bodySmall,
                                    fontWeight = FontWeight.Medium,
                                    color = MaterialTheme.colorScheme.onSurface,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                    modifier = Modifier.weight(1f),
                                )
                                Text(
                                    statusText,
                                    style = MaterialTheme.typography.labelSmall,
                                    color = statusColor,
                                    modifier = Modifier.padding(start = 6.dp),
                                )
                                if (!latestTaskId.isNullOrBlank()) {
                                    Text(
                                        " ›",
                                        style = MaterialTheme.typography.labelMedium,
                                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                                    )
                                }
                            }
                            val metaLine = listOfNotNull(
                                sh.roleName?.takeIf { it.isNotBlank() },
                                sched.takeIf { it.isNotBlank() },
                                lastLbl.takeIf { it.isNotBlank() },
                            ).joinToString(" · ")
                            Row(verticalAlignment = Alignment.CenterVertically, modifier = Modifier.padding(start = 16.dp)) {
                                Text(
                                    metaLine,
                                    style = MaterialTheme.typography.labelSmall,
                                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                    modifier = Modifier.weight(1f),
                                )
                                sh.latestDraft?.takeIf { it.jobId.isNotBlank() && it.date.isNotBlank() }?.let { ld ->
                                    TextButton(
                                        contentPadding = PaddingValues(horizontal = 8.dp, vertical = 0.dp),
                                        onClick = { openDraft(ld.jobId, ld.date) },
                                    ) {
                                        Text(tr("看草稿", "View draft"), style = MaterialTheme.typography.labelSmall, fontWeight = FontWeight.SemiBold)
                                    }
                                }
                                TextButton(
                                    enabled = !busy && !isRunning,
                                    contentPadding = PaddingValues(horizontal = 8.dp, vertical = 0.dp),
                                    onClick = {
                                        st.busyShiftIds = st.busyShiftIds + sh.id
                                        scope.launch {
                                            try {
                                                val r = client.runShift(sh.id)
                                                if (r.ok && r.shift != null) {
                                                    st.shifts = st.shifts.map { if (it.id == sh.id) r.shift else it }
                                                }
                                                refreshSide()
                                            } finally {
                                                st.busyShiftIds = st.busyShiftIds - sh.id
                                            }
                                        }
                                    },
                                ) {
                                    Text(tr("立即运行", "Run now"), style = MaterialTheme.typography.labelSmall)
                                }
                            }
                            if (summaryLine.isNotEmpty()) {
                                Text(
                                    summaryLine,
                                    style = MaterialTheme.typography.labelSmall,
                                    color = if (hasError) ownwardColors.Danger else MaterialTheme.colorScheme.onSurfaceVariant,
                                    maxLines = 2,
                                    overflow = TextOverflow.Ellipsis,
                                    modifier = Modifier.padding(start = 16.dp),
                                )
                            }
                        }
                    }
                }
                if (activeShifts.size > 3) {
                    item(key = "sh-toggle") {
                        TextButton(
                            onClick = { st.shiftsExpanded = !st.shiftsExpanded },
                            modifier = Modifier.padding(horizontal = 12.dp),
                        ) {
                            Text(
                                if (st.shiftsExpanded) tr("收起", "Collapse")
                                else tr("展开其余 ${activeShifts.size - 3} 项", "Show ${activeShifts.size - 3} more"),
                                style = MaterialTheme.typography.labelMedium,
                            )
                        }
                    }
                }
            }

            val quietPrs = quietPrItems(st.workItems).filter { it.id !in st.dismissingPrIds }
            // 6. 本周目标（只读：勾选在网页端做，手机上看进度）
            st.goals?.let { g ->
                val w = goalsWeek(g)
                item { SectionHeader(tr("本周目标", "This week's goals") + (if (w.week.isNotEmpty()) " · ${w.week}" else "") + tr(" · 已完成 ${w.done}/${w.total}", " · ${w.done}/${w.total} done")) }
                items(g.goals.size, key = { i -> "goal-" + g.goals[i].id }) { i -> GoalRow(g.goals[i]) }
            }

            // 7. 项目健康：只摆现在就能动手的，其余收进「+N」
            if (st.stewards.isNotEmpty()) {
                val split = healthSplit(st.stewards)
                item { SectionHeader(tr("项目健康 · ${split.active}/${st.stewards.size}", "Project health · ${split.active}/${st.stewards.size}")) }
                if (split.shown.isEmpty()) item {
                    Text(tr("项目都很安静", "All projects are quiet"), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant,
                        modifier = Modifier.padding(horizontal = 16.dp, vertical = 4.dp))
                }
                items(split.shown.size, key = { i -> "steward-" + split.shown[i].id }) { i -> StewardRow(split.shown[i]) }
                if (split.rest.isNotEmpty()) item { HealthRest(split.rest) }
            }

            // 8. 安静收拢的 GitHub PR 提醒（全部 PR 移出工作列表，在今日页按需展开）
            if (quietPrs.isNotEmpty()) {
                item(key = "quiet-prs") {
                    Surface(
                        shape = RoundedCornerShape(12.dp),
                        color = ownwardColors.Surface1,
                        modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 8.dp),
                    ) {
                        Column(Modifier.fillMaxWidth()) {
                            Row(
                                Modifier
                                    .fillMaxWidth()
                                    .clickable { st.prsExpanded = !st.prsExpanded }
                                    .padding(horizontal = 12.dp, vertical = 10.dp),
                                verticalAlignment = Alignment.CenterVertically,
                            ) {
                                Icon(
                                    if (st.prsExpanded) Icons.Filled.KeyboardArrowDown else Icons.AutoMirrored.Filled.KeyboardArrowRight,
                                    contentDescription = null,
                                    tint = MaterialTheme.colorScheme.onSurfaceVariant,
                                    modifier = Modifier.size(16.dp),
                                )
                                Spacer(Modifier.width(6.dp))
                                Text(
                                    tr("PR · ${quietPrs.size}", "PRs · ${quietPrs.size}"),
                                    style = MaterialTheme.typography.bodySmall,
                                    fontWeight = FontWeight.SemiBold,
                                    modifier = Modifier.weight(1f),
                                )
                                Text(
                                    if (st.prsExpanded) tr("收起", "Collapse") else tr("展开查看", "Expand"),
                                    style = MaterialTheme.typography.labelSmall,
                                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                                )
                            }
                            if (st.prsExpanded) {
                                val nowMs = System.currentTimeMillis()
                                quietPrs.forEach { pr ->
                                    Column(
                                        Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 6.dp),
                                        verticalArrangement = Arrangement.spacedBy(3.dp),
                                    ) {
                                        Text(workHeadline(pr), style = MaterialTheme.typography.bodySmall, fontWeight = FontWeight.Medium, maxLines = 2, overflow = TextOverflow.Ellipsis)
                                        val meta = listOfNotNull(
                                            pr.who.project.takeIf { it.isNotBlank() },
                                            pr.reason.takeIf { it.isNotBlank() },
                                            if (pr.lastAt > 0L) ageText(pr.lastAt, nowMs) else null,
                                        ).joinToString(" · ")
                                        if (meta.isNotEmpty()) {
                                            Text(meta, style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 1, overflow = TextOverflow.Ellipsis)
                                        }
                                        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                            val prUrl = pr.links.url?.takeIf { it.isNotBlank() } ?: pr.links.prUrl?.takeIf { it.isNotBlank() }
                                            if (prUrl != null) {
                                                TextButton(
                                                    contentPadding = PaddingValues(horizontal = 4.dp, vertical = 0.dp),
                                                    onClick = { runCatching { uriHandler.openUri(prUrl) } },
                                                ) { Text(tr("打开 PR", "Open PR"), style = MaterialTheme.typography.labelSmall, fontWeight = FontWeight.SemiBold) }
                                            }
                                            TextButton(
                                                contentPadding = PaddingValues(horizontal = 4.dp, vertical = 0.dp),
                                                onClick = {
                                                    st.dismissingPrIds = st.dismissingPrIds + pr.id
                                                    scope.launch {
                                                        runCatching { client.workItemsSeen(listOf(pr.id)) }
                                                        refreshSide()
                                                        st.dismissingPrIds = st.dismissingPrIds - pr.id
                                                    }
                                                },
                                            ) { Text(tr("不再提醒", "Dismiss"), style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant) }
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
        }
    }

    st.activeDraft?.let { draft ->
        val dirty = st.draftEditText != draft.content
        val hasErr = !draft.lastError.isNullOrBlank()
        AlertDialog(
            onDismissRequest = { if (!st.draftBusy) st.activeDraft = null },
            title = {
                Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
                    Text(draft.title, style = MaterialTheme.typography.titleMedium)
                    if (draft.diffSummary.isNotBlank()) {
                        Text(draft.diffSummary, style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                    }
                }
            },
            text = {
                Column(
                    Modifier
                        .fillMaxWidth()
                        .heightIn(max = 420.dp)
                        .verticalScroll(rememberScrollState()),
                    verticalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        TextButton(onClick = { st.draftEditMode = false }) {
                            Text(tr("预览", "Preview"), fontWeight = if (!st.draftEditMode) FontWeight.Bold else FontWeight.Normal)
                        }
                        TextButton(onClick = { st.draftEditMode = true }) {
                            Text(tr("编辑", "Edit"), fontWeight = if (st.draftEditMode) FontWeight.Bold else FontWeight.Normal)
                        }
                        Spacer(Modifier.weight(1f))
                        if (!draft.writeTaskId.isNullOrBlank() && (draft.status == "writing" || hasErr)) {
                            TextButton(onClick = { st.activeDraft = null; onOpenTask(draft.writeTaskId) }) {
                                Text(tr("查看写入任务", "View write task"))
                            }
                        }
                        if (!draft.docUrl.isNullOrBlank()) {
                            TextButton(onClick = { runCatching { uriHandler.openUri(draft.docUrl) } }) {
                                Text(tr("原文档", "Doc"))
                            }
                        }
                    }
                    if (hasErr) {
                        Text(draft.lastError.orEmpty(), style = MaterialTheme.typography.labelSmall, color = ownwardColors.Danger)
                    }
                    if (st.draftEditMode) {
                        OutlinedTextField(
                            value = st.draftEditText,
                            onValueChange = { st.draftEditText = it },
                            enabled = !st.draftBusy,
                            modifier = Modifier.fillMaxWidth(),
                            minLines = 8,
                        )
                    } else {
                        SelectionContainer {
                            MarkdownText(
                                st.draftEditText,
                                modifier = Modifier.fillMaxWidth(),
                            )
                        }
                    }
                    st.draftFeedback?.let { fb ->
                        Text(fb, style = MaterialTheme.typography.labelSmall, color = if (st.draftFeedbackIsError) ownwardColors.Warn else MaterialTheme.colorScheme.primary)
                    }
                }
            },
            confirmButton = {
                Row(horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                    if (dirty) {
                        TextButton(
                            enabled = !st.draftBusy,
                            onClick = {
                                scope.launch {
                                    st.draftBusy = true
                                    try {
                                        val r = runCatching { client.saveReportDraft(draft.jobId, draft.date, st.draftEditText) }.getOrNull()
                                        if (r?.ok == true && r.draft != null) {
                                            st.activeDraft = r.draft
                                            st.draftEditText = r.draft.content
                                            st.draftFeedback = tr("草稿已保存", "Draft saved")
                                            st.draftFeedbackIsError = false
                                            refreshSide()
                                        } else {
                                            st.draftFeedback = r?.msg?.ifBlank { null } ?: tr("保存失败", "Save failed")
                                            st.draftFeedbackIsError = true
                                        }
                                    } finally {
                                        st.draftBusy = false
                                    }
                                }
                            },
                        ) { Text(tr("保存", "Save")) }
                    }
                    when {
                        draft.status == "writing" -> {
                            TextButton(enabled = false, onClick = {}) {
                                Text(tr("写入中…", "Writing…"))
                            }
                        }
                        draft.status == "written" && !dirty -> {
                            TextButton(enabled = false, onClick = {}) {
                                Text(tr("已写入飞书", "Written to Feishu"))
                            }
                        }
                        else -> {
                            Button(
                                enabled = !st.draftBusy,
                                onClick = {
                                    scope.launch {
                                        st.draftBusy = true
                                        try {
                                            if (st.draftEditText != draft.content) {
                                                val saved = runCatching { client.saveReportDraft(draft.jobId, draft.date, st.draftEditText) }.getOrNull()
                                                if (saved?.ok != true) {
                                                    st.draftFeedback = saved?.msg?.ifBlank { null } ?: tr("保存失败，未派发写入", "Save failed")
                                                    st.draftFeedbackIsError = true
                                                    return@launch
                                                }
                                            }
                                            val r = runCatching { client.approveReportDraft(draft.jobId, draft.date) }.getOrNull()
                                            if (r?.ok == true) {
                                                st.activeDraft = null
                                                st.draftFeedback = r.msg.ifBlank { tr("已开始写入飞书，完成后自动收口", "Writing to Feishu; will auto-complete when done") }
                                                st.draftFeedbackIsError = false
                                                refreshSide()
                                            } else {
                                                st.draftFeedback = r?.msg?.ifBlank { null } ?: tr("派发失败", "Dispatch failed")
                                                st.draftFeedbackIsError = true
                                            }
                                        } finally {
                                            st.draftBusy = false
                                        }
                                    }
                                },
                            ) {
                                Text(
                                    when {
                                        st.draftBusy -> tr("写入中…", "Writing…")
                                        hasErr -> tr("重试写入飞书", "Retry Feishu write")
                                        else -> tr("写入飞书", "Write to Feishu")
                                    },
                                )
                            }
                        }
                    }
                }
            },
            dismissButton = {
                Row(horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                    TextButton(
                        enabled = !st.draftBusy && draft.status != "writing",
                        onClick = {
                            scope.launch {
                                st.draftBusy = true
                                try {
                                    val r = runCatching { client.skipReportDraft(draft.jobId, draft.date) }.getOrNull()
                                    if (r?.ok == true) {
                                        st.activeDraft = null
                                        refreshSide()
                                    } else {
                                        st.draftFeedback = r?.msg?.ifBlank { null } ?: tr("操作失败", "Failed")
                                        st.draftFeedbackIsError = true
                                    }
                                } finally {
                                    st.draftBusy = false
                                }
                            }
                        },
                    ) { Text(tr("跳过", "Skip")) }
                    TextButton(enabled = !st.draftBusy, onClick = { st.activeDraft = null }) { Text(tr("关闭", "Close")) }
                }
            },
        )
    }
}

private fun formatShiftSchedule(sh: ShiftJobItem): String = when (sh.schedule.kind) {
    "every" -> {
        val ms = sh.schedule.everyMs ?: 0L
        if (ms >= 3_600_000L) {
            val h = maxOf(1L, ms / 3_600_000L)
            tr("每 $h 小时", "Every ${h}h")
        } else {
            val m = maxOf(1L, ms / 60_000L)
            tr("每 $m 分钟", "Every ${m}m")
        }
    }
    "at" -> sh.schedule.at ?: tr("单次定时", "One-off")
    else -> {
        val expr = sh.schedule.expr?.trim().orEmpty()
        val parts = expr.split(Regex("\\s+"))
        if (parts.size == 5 && parts[0].all(Char::isDigit) && parts[1].all(Char::isDigit) && parts[2] == "*" && parts[3] == "*") {
            val hhmm = "${parts[1].padStart(2, '0')}:${parts[0].padStart(2, '0')}"
            when (parts[4]) {
                "*" -> tr("每天 $hhmm", "Daily $hhmm")
                "1-5" -> tr("工作日 $hhmm", "Weekdays $hhmm")
                "0,6", "6,0" -> tr("周末 $hhmm", "Weekends $hhmm")
                else -> expr
            }
        } else expr.ifEmpty { "cron" }
    }
}

/** 日期、问候使用 daemon 时区。计数只用过滤后的行动项，避免和审批条重复。 */
@Composable
private fun TodaySummary(count: Int, loaded: Boolean, failed: Boolean, timezone: String?) {
    val now = System.currentTimeMillis()
    val zone = runCatching { timezone?.takeIf { it.isNotBlank() }?.let { java.time.ZoneId.of(it) } }.getOrNull() ?: java.time.ZoneId.systemDefault()
    val date = java.time.format.DateTimeFormatter.ofPattern(tr("M月d日 EEE", "EEE, MMM d"), UiLang.locale).format(java.time.Instant.ofEpochMilli(now).atZone(zone))
    Column(Modifier.fillMaxWidth().padding(horizontal = 18.dp, vertical = 12.dp).semantics(mergeDescendants = true) {},
        verticalArrangement = Arrangement.spacedBy(5.dp)) {
        Text(date, style = MaterialTheme.typography.bodySmall, color = ownwardColors.TextSecondary)
        Text(
            if (loaded) todayHeadline(hourIn(now, timezone), count, failed) else tr("正在整理今天的工作台…", "Putting today together…"),
            style = MaterialTheme.typography.titleLarge,
        )
    }
}

@Composable
private fun GoalRow(g: ai.ownward.app.data.Goal) {
    Row(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 3.dp), verticalAlignment = Alignment.CenterVertically) {
        Text(if (g.done) "☑" else "☐", color = if (g.done) ownwardColors.Success else MaterialTheme.colorScheme.onSurfaceVariant)
        Spacer(Modifier.width(8.dp))
        if (!g.project.isNullOrBlank()) {
            Text(g.project, style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.primary)
            Spacer(Modifier.width(6.dp))
        }
        Text(g.text, style = MaterialTheme.typography.bodyMedium,
            color = if (g.done) MaterialTheme.colorScheme.onSurfaceVariant else MaterialTheme.colorScheme.onSurface,
            textDecoration = if (g.done) androidx.compose.ui.text.style.TextDecoration.LineThrough else null)
    }
}

private fun fill(template: String, n: Int) = template.replace("{0}", n.toString())

@Composable
private fun StewardRow(s: StewardInfo) {
    val st = stewardStatus(s)
    val dot = when (st) {
        "running" -> MaterialTheme.colorScheme.primary
        "attention" -> ownwardColors.Warn
        "dormant" -> MaterialTheme.colorScheme.onSurfaceVariant
        else -> ownwardColors.Success
    }
    val parts = stewardParts(s)
    Row(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 4.dp), verticalAlignment = Alignment.CenterVertically) {
        StatusDot(dot)
        Spacer(Modifier.width(10.dp))
        Text(s.name, style = MaterialTheme.typography.bodyMedium, maxLines = 1)
        Spacer(Modifier.width(8.dp))
        Text(
            if (parts.isEmpty()) tr("暂无阻塞", "Nothing blocking") else parts.joinToString(" · ") { (k, n) -> fill(k, n) },
            style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 1,
        )
    }
}

@Composable
private fun HealthRest(rest: List<StewardInfo>) {
    var open by remember { mutableStateOf(false) }
    Column {
        if (open) rest.forEach { StewardRow(it) }
        TextButton(onClick = { open = !open }, modifier = Modifier.padding(horizontal = 8.dp)) {
            Text(if (open) tr("收起", "Collapse") else tr("+${rest.size} 个项目", "+${rest.size} projects"), style = MaterialTheme.typography.labelSmall)
        }
    }
}

@Composable
private fun SectionErrorRow(text: String) {
    val ownwardColors = LocalOwnwardColors.current
    Row(
        verticalAlignment = Alignment.CenterVertically,
        modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 4.dp),
    ) {
        Box(Modifier.width(3.dp).height(14.dp).background(ownwardColors.Warn))
        Spacer(Modifier.width(8.dp))
        Text(
            tr("这一块没加载出来：", "This section didn't load: ") + text,
            style = MaterialTheme.typography.bodySmall,
            color = ownwardColors.Warn,
            maxLines = 2,
        )
    }
}

/** "2026-08-14T09:30:00+08:00" → "09:30"；解析不出就原样返回 */
private fun fmtClock(iso: String): String {
    val t = iso.indexOf('T')
    return if (t > 0 && iso.length >= t + 6) iso.substring(t + 1, t + 6) else iso
}

@Composable
private fun MeetingStrip(meetings: List<Meeting>) {
    Row(
        Modifier
            .fillMaxWidth()
            .horizontalScroll(rememberScrollState())
            .padding(horizontal = 12.dp, vertical = 6.dp),
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        val uriHandler = LocalUriHandler.current
        meetings.forEach { m ->
            Surface(
                shape = MaterialTheme.shapes.medium,
                color = MaterialTheme.colorScheme.surface,
                modifier = if (m.meetingUrl.isNullOrBlank()) Modifier else Modifier.clickable {
                    runCatching { uriHandler.openUri(m.meetingUrl!!) }
                },
            ) {
                Column(Modifier.padding(horizontal = 12.dp, vertical = 8.dp)) {
                    Text(
                        "${fmtClock(m.start)}–${fmtClock(m.end)}",
                        style = MaterialTheme.typography.labelSmall,
                        color = MaterialTheme.colorScheme.primary,
                    )
                    Text(m.title, style = MaterialTheme.typography.bodySmall, maxLines = 1)
                }
            }
        }
    }
}

@Composable
private fun AttentionRow(item: AttentionItem, onOpenTask: (String) -> Unit) {
    Surface(
        shape = MaterialTheme.shapes.medium,
        color = MaterialTheme.colorScheme.surface,
        modifier = Modifier
            .fillMaxWidth()
            .padding(horizontal = 12.dp, vertical = 3.dp)
            .clickable { onOpenTask(item.taskId) },
    ) {
        Row(Modifier.padding(10.dp), verticalAlignment = Alignment.CenterVertically) {
            StatusDot(if (item.kind == "stuck") ownwardColors.Warn else ownwardColors.Success)
            Spacer(Modifier.width(10.dp))
            Column(Modifier.weight(1f)) {
                Text("${item.project} · ${item.title}", style = MaterialTheme.typography.bodyMedium, maxLines = 1)
                Text(item.detail, style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 2)
            }
        }
    }
}

/** 一张行动卡：kind 标签 + 来源 + 标题 + 理由（必须显示：误判会摧毁信任）。 */
@OptIn(androidx.compose.foundation.layout.ExperimentalLayoutApi::class)
@Composable
private fun ActionCard(
    a: Action,
    client: OwnwardClient,
    onOpenTask: (String) -> Unit,
    onChanged: () -> Unit,
) {
    val scope = rememberCoroutineScope()
    val uriHandler = LocalUriHandler.current
    val kindLabel = KIND_LABEL[a.kind] ?: a.kind
    var busy by remember(a.id) { mutableStateOf(false) }
    var error by remember(a.id) { mutableStateOf<String?>(null) }

    fun setState(state: String) {
        if (busy) return
        busy = true; error = null
        scope.launch {
            try { client.setActionState(a.id, state); onChanged() }
            catch (e: Exception) { error = e.message ?: tr("操作失败", "Action failed") }
            finally { busy = false }
        }
    }

    Surface(
        shape = MaterialTheme.shapes.large,
        color = MaterialTheme.colorScheme.surface,
        modifier = Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 3.dp),
    ) {
        Column(Modifier.padding(12.dp)) {
            // 卡头（类型 · 来源）+ 标题 + 理由合成一个读屏元素；下面的按钮各自一个焦点
            Column(Modifier.semantics(mergeDescendants = true) {}) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Text(kindLabel, style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.primary)
                    Spacer(Modifier.width(8.dp))
                    Text(a.source, style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                    Spacer(Modifier.weight(1f))
                    if (a.state == "snoozed") Text(tr("已暂缓", "Snoozed"), style = MaterialTheme.typography.labelSmall, color = ownwardColors.Warn)
                }
                Spacer(Modifier.height(4.dp))
                Text(a.title, style = MaterialTheme.typography.bodyMedium)
                if (a.reason.isNotBlank()) Text(a.reason, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
            error?.let { Text(it, color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodySmall, maxLines = 3) }

            // 窄屏 / 大字号下按钮换行，不横向滚出屏幕（滚出去的按钮读屏和手指都够不着）
            FlowRow(Modifier.fillMaxWidth()) {
                a.ref.task_id?.let { id ->
                    TextButton(onClick = { onOpenTask(id) }) { Text(if (a.ref.investigated_at != null) tr("看排查任务", "View investigation") else tr("看任务", "View task")) }
                }
                a.ref.url?.takeIf { it.startsWith("http") }?.let { url ->
                    TextButton(onClick = { runCatching { uriHandler.openUri(url) } }) { Text(tr("打开链接", "Open link")) }
                }
                TextButton(enabled = !busy, onClick = { setState("resolved") }) { Text(tr("完成", "Done"), color = ownwardColors.Success) }
                TextButton(enabled = !busy, onClick = { setState("snoozed") }) { Text(tr("暂缓 2 小时", "Snooze 2 h")) }
                TextButton(enabled = !busy, onClick = { setState("dismissed") }) { Text(tr("忽略", "Dismiss"), color = MaterialTheme.colorScheme.onSurfaceVariant) }
            }
        }
    }
}
