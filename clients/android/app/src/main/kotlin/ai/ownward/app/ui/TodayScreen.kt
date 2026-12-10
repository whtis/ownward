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
import androidx.compose.material.icons.filled.Refresh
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
import ai.ownward.app.data.StageArtifact
import ai.ownward.app.data.Meeting
import ai.ownward.app.data.OwnwardClient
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
    var workItems by mutableStateOf<List<ai.ownward.app.data.WorkItem>>(emptyList())
    var shifts by mutableStateOf<List<ShiftJobItem>>(emptyList())
    var reportDrafts by mutableStateOf<List<ReportDraftSummary>>(emptyList())
    var busyShiftIds by mutableStateOf(setOf<String>())
    var shiftsExpanded by mutableStateOf(false)
    var prsExpanded by mutableStateOf(false)
    var dismissingPrIds by mutableStateOf(setOf<String>())
    var activeDraft by mutableStateOf<ReportDraftDetail?>(null)
    var draftBusy by mutableStateOf(false)
    var draftEditMode by mutableStateOf(false)
    var draftEditText by mutableStateOf("")
    var draftConfirmWrite by mutableStateOf(false)
    var draftFeedback by mutableStateOf<String?>(null)
}

/**
 * V4「今日」：页头问候 + 「N 件待办」（口径 = web TodayPage 主栏计数，todayPendingCount），
 * 区块：会议条 → agent 状态 → 待你审的草稿 → 定时任务（仅生效 Shift，带完成状态且可点进最近一次运行）→ 行动卡 → 本周目标 → 项目健康。
 */
@OptIn(ExperimentalMaterial3Api::class, ExperimentalLayoutApi::class)
@Composable
fun TodayScreen(
    client: OwnwardClient,
    onOpenTask: (String) -> Unit,
    onOpenSettings: () -> Unit,
    initialDraftKey: String? = null,
    onDraftConsumed: () -> Unit = {},
    bridgedActionIds: Set<String> = emptySet(),
) {
    val st = remember { TodayState() }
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
                    st.draftConfirmWrite = false
                    st.draftFeedback = null
                } else {
                    st.draftFeedback = r?.msg?.ifBlank { null } ?: tr("找不到该草稿", "Draft not found")
                }
            } finally {
                st.draftBusy = false
            }
        }
    }

    LaunchedEffect(initialDraftKey) {
        val key = initialDraftKey?.trim() ?: return@LaunchedEffect
        val idx = key.lastIndexOf(':')
        if (idx > 0) {
            openDraft(key.substring(0, idx), key.substring(idx + 1))
        }
        onDraftConsumed()
    }

    // 锦上添花的两块：取不到就安静地不显示（同 web today/store）
    suspend fun refreshSide() = coroutineScope {
        val g = async { runCatching { client.goals() }.getOrNull() }
        val s = async { runCatching { client.stewards().stewards }.getOrNull() }
        val tz = async { runCatching { client.state().timezone }.getOrNull() }
        val wi = async { runCatching { client.workItems().items }.getOrNull() }
        val sh = async { runCatching { client.shifts() }.getOrNull() }
        val dr = async { runCatching { client.reportDrafts() }.getOrNull() }
        st.goals = g.await()?.takeIf { it.goals.isNotEmpty() }
        st.stewards = s.await().orEmpty()
        tz.await()?.let { st.timezone = it }
        wi.await()?.let { st.workItems = it }
        sh.await()?.takeIf { it.ok }?.let { st.shifts = it.shifts }
        dr.await()?.takeIf { it.ok }?.let { st.reportDrafts = it.drafts }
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
            TopAppBar(
                title = {
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Text(tr("今日", "Today"), fontWeight = FontWeight.Bold, maxLines = 1, overflow = TextOverflow.Ellipsis,
                            modifier = Modifier.weight(1f, fill = false))
                        if (androidx.compose.ui.platform.LocalDensity.current.fontScale < 1.5f) {
                            Spacer(Modifier.width(8.dp))
                            TodayCapsule(
                                actions = st.actions,
                                attention = st.attention,
                                pendingDrafts = st.reportDrafts.count { it.status == "pending" },
                                errors = st.errors,
                                loadedOnce = st.loadedOnce,
                                offline = st.offline,
                            )
                        }
                    }
                },
                modifier = Modifier.glassBar(),
                colors = TopAppBarDefaults.topAppBarColors(containerColor = Color.Transparent),
                actions = {
                    IconButton(onClick = { scope.launch { refresh(); refreshSide() } }) {
                        Icon(Icons.Filled.Refresh, tr("刷新", "Refresh"))
                    }
                    IconButton(onClick = onOpenSettings) {
                        Icon(Icons.Filled.Settings, tr("设置", "Settings"))
                    }
                },
            )
        },
    ) { padding ->
        androidx.compose.material3.pulltorefresh.PullToRefreshBox(
            isRefreshing = st.refreshing,
            onRefresh = {
                scope.launch {
                    st.refreshing = true
                    try { refresh(); refreshSide() } finally { st.refreshing = false }
                }
            },
            modifier = Modifier.fillMaxSize().padding(top = padding.calculateTopPadding()),
        ) {
        LazyColumn(
            Modifier.fillMaxSize().hazeContent(),
            contentPadding = PaddingValues(
                top = 4.dp,
                bottom = LocalBottomBarPadding.current + 16.dp,
            ),
        ) {
            val visibleActions = todayActions(st.actions, bridgedActionIds)
            item { TodayGreeting(visibleActions, st.attention, st.reportDrafts.count { it.status == "pending" }, st.loadedOnce, st.timezone) }
            item { ErrorBanner(st.error) }
            if (st.activeDraft == null && !st.draftFeedback.isNullOrBlank()) {
                item(key = "draft-feedback") {
                    Surface(
                        shape = RoundedCornerShape(10.dp),
                        color = ownwardColors.Warn.copy(alpha = 0.14f),
                        modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 4.dp),
                    ) {
                        Row(
                            verticalAlignment = Alignment.CenterVertically,
                            modifier = Modifier.padding(horizontal = 12.dp, vertical = 6.dp),
                        ) {
                            Text(
                                st.draftFeedback.orEmpty(),
                                style = MaterialTheme.typography.bodySmall,
                                color = ownwardColors.Warn,
                                modifier = Modifier.weight(1f),
                            )
                            TextButton(onClick = { st.draftFeedback = null }) {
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
                item { SectionHeader(tr("agent 状态", "Agent status")) }
                if (showAttentionError) {
                    item { SectionErrorRow(st.errors["attention"] ?: "") }
                }
                items(attention.size, key = { i -> attention[i].taskId }) { i ->
                    AttentionRow(attention[i], onOpenTask)
                }
            }

            // 2. 待你审的草稿（如日会周表草稿：预览、编辑、人工确认写入）
            if (st.reportDrafts.isNotEmpty()) {
                item(key = "hdr-report-drafts") {
                    SectionHeader(tr("待你审的草稿 · ${st.reportDrafts.size}", "Drafts to review · ${st.reportDrafts.size}"))
                }
                items(st.reportDrafts.size, key = { i -> "rd-" + st.reportDrafts[i].id }) { i ->
                    val d = st.reportDrafts[i]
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
                                Box(Modifier.size(8.dp).background(if (d.status == "writing") MaterialTheme.colorScheme.primary else ownwardColors.Warn, CircleShape))
                                Spacer(Modifier.width(8.dp))
                                Text(d.title, style = MaterialTheme.typography.bodySmall, fontWeight = FontWeight.SemiBold, modifier = Modifier.weight(1f))
                                Text(
                                    if (d.status == "writing") tr("写入中…", "Writing…") else tr("待审", "Pending"),
                                    style = MaterialTheme.typography.labelSmall,
                                    color = if (d.status == "writing") MaterialTheme.colorScheme.primary else ownwardColors.Warn,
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
                                TextButton(onClick = { openDraft(d.jobId, d.date) }) {
                                    Text(tr("看草稿", "View draft"), style = MaterialTheme.typography.labelSmall, fontWeight = FontWeight.SemiBold)
                                }
                                d.docUrl?.takeIf { it.startsWith("http") }?.let { url ->
                                    TextButton(onClick = { runCatching { uriHandler.openUri(url) } }) {
                                        Text(tr("打开原文档", "Open doc"), style = MaterialTheme.typography.labelSmall)
                                    }
                                }
                                if (d.status == "writing" && !d.writeTaskId.isNullOrBlank()) {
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

            // 3. 定时任务（仅展示当前生效 enabled=true 的 Shift，明确完成情况并支持点击进入最近一次执行记录）
            val activeShifts = st.shifts.filter { it.enabled }
            if (activeShifts.isNotEmpty()) {
                item(key = "hdr-shifts") {
                    SectionHeader(tr("定时任务 · ${activeShifts.size}", "Scheduled tasks · ${activeShifts.size}"))
                }
                val shownShifts = if (st.shiftsExpanded) activeShifts else activeShifts.take(5)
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
                if (activeShifts.size > 5) {
                    item(key = "sh-toggle") {
                        TextButton(
                            onClick = { st.shiftsExpanded = !st.shiftsExpanded },
                            modifier = Modifier.padding(horizontal = 12.dp),
                        ) {
                            Text(
                                if (st.shiftsExpanded) tr("收起", "Collapse")
                                else tr("展开其余 ${activeShifts.size - 5} 项", "Show ${activeShifts.size - 5} more"),
                                style = MaterialTheme.typography.labelMedium,
                            )
                        }
                    }
                }
            }

            // 5. 行动卡 (Actions)
            val showActionsError = st.errors.containsKey("actions")
            val actions = visibleActions
            if (actions.isNotEmpty() || showActionsError) {
                item { SectionHeader(tr("行动卡", "Actions")) }
                if (showActionsError) {
                    item { SectionErrorRow(st.errors["actions"] ?: "") }
                }
                items(actions.size, key = { i -> actions[i].id }) { i ->
                    ActionCard(actions[i], client, onOpenTask) {
                        st.actions = st.actions.filter { it.id != actions[i].id }
                        scope.launch { refresh() }
                    }
                }
            }

            val quietPrs = quietPrItems(st.workItems).filter { it.id !in st.dismissingPrIds }
            if (st.loadedOnce && !st.offline && st.reportDrafts.isEmpty() && activeShifts.isEmpty() && st.attention.isEmpty() && actions.isEmpty() && quietPrs.isEmpty() && st.errors.isEmpty()) {
                item {
                    Text(
                        tr("都处理完了", "All caught up"),
                        style = MaterialTheme.typography.bodyMedium,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                        modifier = Modifier.padding(32.dp),
                    )
                }
            }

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
                        if (!draft.docUrl.isNullOrBlank()) {
                            Spacer(Modifier.weight(1f))
                            TextButton(onClick = { runCatching { uriHandler.openUri(draft.docUrl) } }) {
                                Text(tr("原文档", "Doc"))
                            }
                        }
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
                        Text(fb, style = MaterialTheme.typography.labelSmall, color = ownwardColors.Warn)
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
                                            refreshSide()
                                        } else {
                                            st.draftFeedback = r?.msg?.ifBlank { null } ?: tr("保存失败", "Save failed")
                                        }
                                    } finally {
                                        st.draftBusy = false
                                    }
                                }
                            },
                        ) { Text(tr("保存", "Save")) }
                    }
                    if (draft.status == "writing" && !draft.writeTaskId.isNullOrBlank()) {
                        Button(onClick = { st.activeDraft = null; onOpenTask(draft.writeTaskId) }) {
                            Text(tr("查看写入", "View write"))
                        }
                    } else {
                        Button(
                            enabled = !st.draftBusy,
                            onClick = { st.draftConfirmWrite = true },
                        ) { Text(tr("确认写入", "Approve write")) }
                    }
                }
            },
            dismissButton = {
                Row(horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                    TextButton(
                        enabled = !st.draftBusy,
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

        if (st.draftConfirmWrite) {
            AlertDialog(
                onDismissRequest = { st.draftConfirmWrite = false },
                title = { Text(tr("确认写入飞书文档？", "Write to Feishu doc?")) },
                text = { Text(tr("将派发任务把这份已审阅草稿局部写入对应单元格并回读核验。", "This will dispatch a task to write the reviewed draft into the target cells and verify.")) },
                confirmButton = {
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
                                            st.draftConfirmWrite = false
                                            return@launch
                                        }
                                    }
                                    val r = runCatching { client.approveReportDraft(draft.jobId, draft.date) }.getOrNull()
                                    st.draftConfirmWrite = false
                                    if (r?.ok == true) {
                                        st.activeDraft = null
                                        refreshSide()
                                        r.taskId?.takeIf { it.isNotBlank() }?.let { onOpenTask(it) }
                                    } else {
                                        st.draftFeedback = r?.msg?.ifBlank { null } ?: tr("派发失败", "Dispatch failed")
                                    }
                                } finally {
                                    st.draftBusy = false
                                }
                            }
                        },
                    ) { Text(tr("确定写入", "Confirm")) }
                },
                dismissButton = {
                    TextButton(onClick = { st.draftConfirmWrite = false }) { Text(tr("取消", "Cancel")) }
                },
            )
        }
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

/** 页头那颗胶囊：「N 件待办」（todayPendingCount，与 web 今日页主栏计数同口径）；卡住的标红、有区块没加载出来标黄 */
@Composable
private fun TodayCapsule(
    actions: List<Action>,
    attention: List<AttentionItem>,
    pendingDrafts: Int,
    errors: Map<String, String>,
    loadedOnce: Boolean,
    offline: Boolean,
) {
    val text: String
    val color: Color
    val ownwardColors = LocalOwnwardColors.current
    if (offline) {
        text = tr("离线", "Offline")
        color = MaterialTheme.colorScheme.onSurfaceVariant
    } else if (!loadedOnce) {
        text = tr("加载中", "Loading")
        color = MaterialTheme.colorScheme.onSurfaceVariant
    } else {
        val n = todayPendingCount(actions, attention, pendingDrafts)
        text = if (n > 0) tr("$n 件待办", "$n to do") else if (errors.isNotEmpty()) tr("部分未加载", "Partly not loaded") else tr("都处理完了", "All caught up")
        color = when {
            attention.any { it.kind == "stuck" } -> ownwardColors.Danger
            errors.isNotEmpty() -> ownwardColors.Warn
            n > 0 -> MaterialTheme.colorScheme.primary
            else -> ownwardColors.Success
        }
    }

    // 高度不写死：字体放到 200% 时 labelSmall 有 22sp 以上，写死 22dp 会把字裁掉
    Surface(
        shape = CircleShape,
        color = color.copy(alpha = 0.14f),
        modifier = Modifier.heightIn(min = 22.dp).semantics(mergeDescendants = true) {},
    ) {
        Row(
            verticalAlignment = Alignment.CenterVertically,
            modifier = Modifier.padding(horizontal = 8.dp, vertical = 2.dp),
        ) {
            Box(
                Modifier
                    .size(6.dp)
                    .background(color, CircleShape)
            )
            Spacer(Modifier.width(5.dp))
            Text(
                text,
                style = MaterialTheme.typography.labelSmall,
                color = color,
                maxLines = 1,
                softWrap = false,
            )
        }
    }
}

/** 问候 + 日期，按 daemon 时区（/api/state.timezone），不按手机本地 */
@Composable
private fun TodayGreeting(actions: List<Action>, attention: List<AttentionItem>, pendingDrafts: Int, loadedOnce: Boolean, timezone: String?) {
    val now = System.currentTimeMillis()
    val zone = runCatching { timezone?.takeIf { it.isNotBlank() }?.let { java.time.ZoneId.of(it) } }.getOrNull() ?: java.time.ZoneId.systemDefault()
    val date = java.time.format.DateTimeFormatter.ofPattern(tr("M月d日 EEE", "EEE, MMM d"), UiLang.locale).format(java.time.Instant.ofEpochMilli(now).atZone(zone))
    val n = if (loadedOnce) todayPendingCount(actions, attention, pendingDrafts) else null
    Column(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 6.dp)) {
        Text(hello(hourIn(now, timezone)) + tr("，", ", ") + date, style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.SemiBold)
        if (n != null) Text(
            if (n > 0) tr("$n 件待办", "$n to do") else tr("没有要你动手的事", "Nothing needs your hands"),
            style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant,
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

/** 草稿面板的状态：读取中 / 读不到 / 读到了（text 是人正在改的那份） */
private sealed class StageView {
    object Loading : StageView()
    data class Failed(val msg: String) : StageView()
    data class Ready(val art: StageArtifact, val text: String) : StageView()
}

/**
 * 一张行动卡：kind 标签 + 来源 + 标题 + 理由（必须显示：误判会摧毁信任）。
 * 预制草稿（web today/ActionCard 同一套）：卡上先露一行「草稿预览」（折叠），点徽标 / 「展开草稿」才读正文；
 * 正文可改，「发送」永远要人点（红线 4），发送走 sendStagedDraft（路径 / body 与 web 逐字一样），失败把服务端 msg 原样显示在卡上。
 */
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
    val clipboard = androidx.compose.ui.platform.LocalClipboardManager.current
    val kindLabel = KIND_LABEL[a.kind] ?: a.kind
    val badge = stageBadge(a)
    val preview = stagePreview(a)
    var stage by remember(a.id) { mutableStateOf<StageView?>(null) }
    var busy by remember(a.id) { mutableStateOf(false) }
    var error by remember(a.id) { mutableStateOf<String?>(null) }
    var notice by remember(a.id) { mutableStateOf<String?>(null) }

    fun loadStage() {
        stage = StageView.Loading
        scope.launch {
            stage = try { client.actionStage(a.id).let { StageView.Ready(it, it.body) } }
            catch (e: Exception) { StageView.Failed(tr("草稿读取失败：", "Failed to read the draft: ") + (e.message ?: tr("未知原因", "unknown reason"))) }
        }
    }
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
            // 卡头（类型 · 来源 · 徽标）+ 标题 + 理由合成一个读屏元素；下面的按钮各自一个焦点
            Column(Modifier.semantics(mergeDescendants = true) {}) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Text(kindLabel, style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.primary)
                Spacer(Modifier.width(8.dp))
                Text(a.source, style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                Spacer(Modifier.weight(1f))
                badge?.let { b ->
                    val c = when (b.tone) { "accent" -> MaterialTheme.colorScheme.primary; "warn" -> ownwardColors.Warn; "bad" -> ownwardColors.Danger; else -> MaterialTheme.colorScheme.onSurfaceVariant }
                    Text(
                        b.text, style = MaterialTheme.typography.labelSmall, color = c,
                        modifier = if (b.toggle) Modifier.minimumInteractiveComponentSize()
                            .clickable(role = Role.Button) { if (stage != null) stage = null else loadStage() } else Modifier,
                    )
                    Spacer(Modifier.width(6.dp))
                }
                if (a.state == "snoozed") Text(tr("已暂缓", "Snoozed"), style = MaterialTheme.typography.labelSmall, color = ownwardColors.Warn)
            }
            Spacer(Modifier.height(4.dp))
            Text(a.title, style = MaterialTheme.typography.bodyMedium)
            if (a.reason.isNotBlank()) Text(a.reason, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
            badge?.takeIf { !it.toggle && it.title.isNotEmpty() }?.let {
                Text(it.title, style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
            }

            when (val v = stage) {
                null -> if (preview.isNotEmpty()) {
                    Spacer(Modifier.height(6.dp))
                    Surface(shape = MaterialTheme.shapes.small, color = MaterialTheme.colorScheme.surfaceVariant.copy(alpha = 0.5f),
                        modifier = Modifier.fillMaxWidth().clickable { loadStage() }) {
                        Column(Modifier.padding(8.dp)) {
                            Text(tr("草稿预览", "Draft preview"), style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.primary)
                            Text(preview, style = MaterialTheme.typography.bodySmall, maxLines = 3)
                            Text(tr("展开草稿 ›", "Expand draft ›"), style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                        }
                    }
                }
                StageView.Loading -> Text(tr("正在读取草稿…", "Loading draft…"), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant,
                    modifier = Modifier.padding(vertical = 6.dp))
                is StageView.Failed -> Text(v.msg, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.error,
                    modifier = Modifier.padding(vertical = 6.dp))
                is StageView.Ready -> {
                    val plan = stageSendPlan(a, v.art.kind)
                    Spacer(Modifier.height(6.dp))
                    if (a.stage?.status == "stale") Text(tr("草稿生成后又有新动态，建议核对后再用", "There's new activity since the draft was made; review it before using"), style = MaterialTheme.typography.labelSmall, color = ownwardColors.Warn)
                    if (v.art.basis.isNotEmpty()) Text(tr("基于：", "Based on: ") + v.art.basis.joinToString(tr("；", "; ")) { it.label + (it.at?.let { at -> " ($at)" } ?: "") },
                        style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                    v.art.caveats.forEach { Text("· $it", style = MaterialTheme.typography.labelSmall, color = ownwardColors.Warn) }
                    OutlinedTextField(
                        value = v.text,
                        onValueChange = { stage = v.copy(text = it) },
                        enabled = !busy,
                        label = { Text(if (plan is SendPlan.Copy) tr("Review 意见草稿", "Review comment draft") else tr("回复草稿", "Reply draft")) },
                        modifier = Modifier.fillMaxWidth(),
                        minLines = 3,
                    )
                    Row(Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()), verticalAlignment = Alignment.CenterVertically) {
                        if (plan is SendPlan.Copy) {
                            TextButton(enabled = !busy, onClick = {
                                if (v.text.isBlank()) { error = tr("意见内容为空", "The comment is empty"); return@TextButton }
                                clipboard.setText(androidx.compose.ui.text.AnnotatedString(v.text.trim()))
                                scope.launch { runCatching { client.stageFeedback(a.id, stageOutcome(v.text, v.art.body)) } }
                                notice = tr("已复制 Review 意见", "Review comment copied")
                            }) { Text(tr("复制意见", "Copy comment")) }
                        } else {
                            TextButton(enabled = !busy && plan !is SendPlan.None, onClick = {
                                busy = true; error = null
                                scope.launch {
                                    val msg = sendStagedDraft(client, a, v.art.kind, v.art.body, v.text)
                                    busy = false
                                    if (msg != null) error = msg else { stage = null; notice = tr("已发送", "Sent"); onChanged() }
                                }
                            }) { Text(if (a.source == "gmail") tr("发送邮件回复", "Send email reply") else tr("发送回复", "Send reply"), fontWeight = FontWeight.SemiBold) }
                            if (plan is SendPlan.None) Text(plan.why, style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                        }
                        Spacer(Modifier.weight(1f))
                        TextButton(enabled = !busy, onClick = {
                            scope.launch { runCatching { client.stageFeedback(a.id, "discarded") } }
                            stage = null; notice = tr("已放弃草稿", "Draft discarded")
                        }) { Text(tr("放弃草稿", "Discard draft"), color = MaterialTheme.colorScheme.onSurfaceVariant) }
                        TextButton(onClick = { stage = null }) { Text(tr("收起", "Collapse")) }
                    }
                }
            }
            error?.let { Text(it, color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodySmall, maxLines = 3) }
            notice?.let { Text(it, color = ownwardColors.Success, style = MaterialTheme.typography.labelSmall) }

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
