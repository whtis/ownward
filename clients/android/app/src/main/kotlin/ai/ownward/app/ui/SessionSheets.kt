package ai.ownward.app.ui

import ai.ownward.app.data.AgentState
import ai.ownward.app.data.ApprovalRuleView
import ai.ownward.app.data.Decision
import ai.ownward.app.data.OwnwardClient
import ai.ownward.app.data.ProvidersUsage
import ai.ownward.app.data.ProviderUsage
import ai.ownward.app.data.RepoStatus
import ai.ownward.app.data.TurnSummary
import ai.ownward.app.data.WorkItemDetailLite
import ai.ownward.app.ui.theme.ownwardColors
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.KeyboardArrowDown
import androidx.compose.material.icons.filled.KeyboardArrowUp
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.SegmentedButton
import androidx.compose.material3.SegmentedButtonDefaults
import androidx.compose.material3.SingleChoiceSegmentedButtonRow
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.launch

/** 会话抽屉三页：过程 / 改动 / 任务（对齐 web Drawer.tsx） */
enum class SessionSheetTab { PROCESS, CHANGES, TASK }

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun SessionDrawerSheet(
    client: OwnwardClient,
    taskId: String,
    state: AgentState?,
    detail: WorkItemDetailLite?,
    segs: List<Segment>,
    usage: ProvidersUsage?,
    allowFullAccess: Boolean,
    timezone: String?,
    initialTab: SessionSheetTab,
    initialTurnStart: Int?,
    onDismiss: () -> Unit,
    onOpenEngineSheet: () -> Unit,
    onOpenAssistant: (String) -> Unit,
    onSetMode: (String) -> Unit,
    onSetControl: (String) -> Unit,
    onQuoteIntoComposer: (String) -> Unit,
    onSnackbar: (String) -> Unit,
) {
    val sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true)
    var tab by remember(initialTab) { mutableStateOf(initialTab) }
    var turnStart by remember(initialTurnStart) { mutableStateOf(initialTurnStart) }

    // 改动页状态（按需加载）
    var repo by remember(taskId) { mutableStateOf<RepoStatus?>(null) }
    var repoErr by remember(taskId) { mutableStateOf<String?>(null) }
    var diffFiles by remember(taskId) { mutableStateOf<List<DiffFile>?>(null) }
    var diffErr by remember(taskId) { mutableStateOf<String?>(null) }
    var turns by remember(taskId) { mutableStateOf<List<TurnSummary>>(emptyList()) }
    var loadingChanges by remember(taskId) { mutableStateOf(false) }
    var changesLoaded by remember(taskId) { mutableStateOf(false) }

    // 任务页审批信息（按需加载）
    var infoRules by remember(taskId) { mutableStateOf<List<ApprovalRuleView>?>(null) }
    var infoDecided by remember(taskId) { mutableStateOf<List<Decision>?>(null) }
    val scope = rememberCoroutineScope()

    suspend fun loadChanges() {
        loadingChanges = true
        repoErr = null
        diffErr = null
        try {
            val status = client.repoStatus(taskId)
            repo = status
            val diffRes = client.repoDiff(taskId)
            if (diffRes.ok) {
                diffFiles = parseUnifiedDiff(diffRes.text)
            } else {
                diffErr = diffRes.msg.ifBlank { tr("diff 获取失败", "Failed to load diff") }
                diffFiles = emptyList()
            }
            turns = runCatching { client.repoTurns(taskId).turns }.getOrDefault(emptyList())
        } catch (e: Exception) {
            if (e is kotlinx.coroutines.CancellationException) throw e
            repoErr = e.message ?: tr("无法读取仓库状态", "Couldn't read repo status")
            diffFiles = emptyList()
        } finally {
            loadingChanges = false
            changesLoaded = true
        }
    }

    suspend fun loadInfo() {
        infoRules = runCatching { client.approvalRules().filter { it.scope == "session" && it.sessionId == taskId } }.getOrDefault(emptyList())
        infoDecided = runCatching { client.decisions("decided", taskId = taskId, limit = 10) }.getOrDefault(emptyList())
    }

    LaunchedEffect(tab) {
        if (tab == SessionSheetTab.CHANGES && !changesLoaded) loadChanges()
        if (tab == SessionSheetTab.TASK && infoRules == null) loadInfo()
    }

    val selectedK = pickSegment(segs, state?.omitted ?: 0, turnStart)
    val errs = if (selectedK in segs.indices) segs[selectedK].errors else 0

    ModalBottomSheet(
        onDismissRequest = onDismiss,
        sheetState = sheetState,
    ) {
        Column(
            Modifier
                .fillMaxWidth()
                .fillMaxHeight(0.86f)
                .navigationBarsPadding(),
        ) {
            SingleChoiceSegmentedButtonRow(
                Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 16.dp, vertical = 4.dp),
            ) {
                val tabs = SessionSheetTab.entries
                tabs.forEachIndexed { idx, t ->
                    val label = when (t) {
                        SessionSheetTab.PROCESS -> tr("过程", "Process")
                        SessionSheetTab.CHANGES -> tr("改动", "Changes")
                        SessionSheetTab.TASK -> tr("任务", "Task")
                    }
                    SegmentedButton(
                        selected = tab == t,
                        onClick = { tab = t },
                        shape = SegmentedButtonDefaults.itemShape(idx, tabs.size),
                        icon = {},
                        label = {
                            Row(verticalAlignment = Alignment.CenterVertically) {
                                Text(label, maxLines = 1, softWrap = false)
                                if (t == SessionSheetTab.PROCESS && errs > 0) {
                                    Text(
                                        " $errs",
                                        color = ownwardColors.Danger,
                                        fontWeight = FontWeight.Bold,
                                        maxLines = 1,
                                    )
                                }
                            }
                        },
                    )
                }
            }
            HorizontalDivider(color = ownwardColors.OutlineFaint, modifier = Modifier.padding(top = 4.dp))

            when (tab) {
                SessionSheetTab.PROCESS -> ProcessSheetBody(
                    state = state,
                    segs = segs,
                    client = client,
                    turnStart = turnStart,
                    onPickTurn = { turnStart = it },
                )
                SessionSheetTab.CHANGES -> ChangesSheetBody(
                    client = client,
                    taskId = taskId,
                    state = state,
                    segs = segs,
                    turnStart = turnStart,
                    repo = repo,
                    repoErr = repoErr,
                    diffFiles = diffFiles,
                    diffErr = diffErr,
                    turns = turns,
                    loading = loadingChanges,
                    onRefresh = { scope.launch { loadChanges() } },
                    onQuote = { quote ->
                        onQuoteIntoComposer(quote)
                        onDismiss()
                    },
                )
                SessionSheetTab.TASK -> TaskInfoSheetBody(
                    client = client,
                    state = state,
                    detail = detail,
                    taskId = taskId,
                    usage = usage,
                    allowFullAccess = allowFullAccess,
                    timezone = timezone,
                    infoRules = infoRules,
                    infoDecided = infoDecided,
                    onOpenAssistant = { id ->
                        onDismiss()
                        onOpenAssistant(id)
                    },
                    onOpenEngineSheet = {
                        onDismiss()
                        onOpenEngineSheet()
                    },
                    onSetMode = onSetMode,
                    onSetControl = { action ->
                        onDismiss()
                        onSetControl(action)
                    },
                    onRevokeRule = { rule ->
                        scope.launch {
                            val fail = runCatching { client.approvalRevoke(rule.id) }.exceptionOrNull()
                            loadInfo()
                            onSnackbar(fail?.message ?: tr("已撤销", "Revoked"))
                        }
                    },
                )
            }
        }
    }
}

/* ---------------- 过程页 ---------------- */
@Composable
private fun ProcessSheetBody(
    state: AgentState?,
    segs: List<Segment>,
    client: OwnwardClient,
    turnStart: Int?,
    onPickTurn: (Int?) -> Unit,
) {
    val msgs = state?.messages.orEmpty()
    val omitted = state?.omitted ?: 0
    val k = pickSegment(segs, omitted, turnStart)
    if (state == null) {
        Box(Modifier.fillMaxWidth().padding(32.dp), contentAlignment = Alignment.Center) {
            CircularProgressIndicator(Modifier.size(24.dp), strokeWidth = 2.dp)
        }
        return
    }
    if (k < 0) {
        Text(
            tr("还没有过程记录", "No process log yet"),
            style = MaterialTheme.typography.bodyMedium,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
            modifier = Modifier.padding(24.dp),
        )
        return
    }
    val seg = segs[k]
    val isLatest = k == segs.lastIndex
    val sum = remember(seg, msgs) { segmentSummary(seg, msgs) }
    val procMsgs = remember(seg, msgs) { seg.process.mapNotNull { msgs.getOrNull(it) } }
    val feed = remember(procMsgs) { foldToolRuns(procMsgs) }

    LazyColumn(
        Modifier.fillMaxWidth(),
        contentPadding = PaddingValues(bottom = 24.dp),
    ) {
        item(key = "nav") {
            Row(
                Modifier.fillMaxWidth().padding(horizontal = 8.dp, vertical = 4.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                TextButton(
                    enabled = k > 0,
                    onClick = { onPickTurn(segs[k - 1].start + omitted) },
                ) { Text(tr("‹ 上一轮", "‹ Previous")) }
                Column(Modifier.weight(1f), horizontalAlignment = Alignment.CenterHorizontally) {
                    Text(
                        tr("第 ${k + 1} / ${segs.size} 轮", "Round ${k + 1} / ${segs.size}"),
                        style = MaterialTheme.typography.labelMedium,
                        fontFamily = FontFamily.Monospace,
                    )
                    val turnEnd = matchSegmentTurnEnd(msgs, segs, k, state.turnEnds)
                    val alert = segmentAlert(seg, msgs, turnEnd)
                    val statusLabel = when {
                        seg.running -> tr("进行中", "In progress")
                        alert != null -> alert.label
                        else -> segmentStatus(seg)
                    }
                    val metaParts = listOf(
                        statusLabel,
                        durationText(sum.durationMs),
                    ).filter { it.isNotEmpty() }.joinToString(" · ")
                    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                        Text(
                            metaParts,
                            style = MaterialTheme.typography.labelSmall,
                            color = when {
                                seg.running -> ownwardColors.Success
                                alert?.tone == "bad" -> ownwardColors.Danger
                                alert?.tone == "warn" -> ownwardColors.Warn
                                else -> MaterialTheme.colorScheme.onSurfaceVariant
                            },
                        )
                        if (seg.errors > 0) {
                            Text(
                                tr("⚠ ${seg.errors} 出错", "⚠ ${seg.errors} errors"),
                                style = MaterialTheme.typography.labelSmall,
                                color = ownwardColors.Danger,
                                fontWeight = FontWeight.SemiBold,
                            )
                        }
                    }
                }
                TextButton(
                    enabled = !isLatest,
                    onClick = { onPickTurn(if (k + 1 == segs.lastIndex) null else segs[k + 1].start + omitted) },
                ) { Text(tr("下一轮 ›", "Next ›")) }
            }
        }
        item(key = "title") {
            Text(
                segmentTitle(seg, msgs, omitted, k),
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                maxLines = 2,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 4.dp),
            )
        }
        if (isLatest && state.plan.isNotEmpty()) {
            item(key = "plan") { PlanStrip(state.plan) }
        }
        if (procMsgs.isEmpty()) {
            item(key = "empty") {
                Text(
                    if (seg.running) tr("agent 正在思考…", "The agent is thinking…")
                    else tr("这一轮没有中间过程，直接给出了答复", "No intermediate steps in this round"),
                    style = MaterialTheme.typography.bodyMedium,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    modifier = Modifier.padding(24.dp),
                )
            }
        } else {
            items(feed.size, key = { "proc-${seg.start + omitted}-${feed[it].index}" }) { i ->
                when (val item = feed[i]) {
                    is FeedItem.Tools -> ToolRunGroup(
                        msgs = item.msgs,
                        live = seg.running && i == feed.lastIndex,
                        initiallyOpen = feedErrors(item) > 0,
                    )
                    is FeedItem.One -> {
                        val m = item.msg
                        when (m.role) {
                            "tool" -> ToolRow(name = m.toolDisplayName(), text = m.text, initiallyOpen = m.isToolError(), isError = m.isToolError())
                            "thinking" -> ThinkingProcessRow(m.text)
                            else -> DevMessageRow(msg = m, client = client, allMsgs = msgs, msgIndex = seg.process.getOrElse(item.index) { -1 }, readOnlyAsk = true)
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun ThinkingProcessRow(text: String) {
    var open by remember { mutableStateOf(false) }
    val preview = text.trim().replace(Regex("\\s+"), " ").take(72)
    Column(
        Modifier
            .fillMaxWidth()
            .clickable { open = !open }
            .padding(horizontal = 16.dp, vertical = 5.dp),
    ) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Text(
                tr("思考", "Thought"),
                style = MaterialTheme.typography.labelSmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                fontWeight = FontWeight.SemiBold,
            )
            Spacer(Modifier.width(8.dp))
            Text(
                preview.ifEmpty { tr("（空）", "(empty)") },
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant.copy(alpha = 0.75f),
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f),
            )
            Icon(
                if (open) Icons.Filled.KeyboardArrowUp else Icons.Filled.KeyboardArrowDown,
                contentDescription = null,
                tint = ownwardColors.TextDim,
                modifier = Modifier.size(16.dp),
            )
        }
        if (open) {
            Text(
                text,
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(top = 6.dp)
                    .background(ownwardColors.Surface2, RoundedCornerShape(8.dp))
                    .padding(10.dp),
            )
        }
    }
}

/* ---------------- 改动页 ---------------- */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun ChangesSheetBody(
    client: OwnwardClient,
    taskId: String,
    state: AgentState?,
    segs: List<Segment>,
    turnStart: Int?,
    repo: RepoStatus?,
    repoErr: String?,
    diffFiles: List<DiffFile>?,
    diffErr: String?,
    turns: List<TurnSummary>,
    loading: Boolean,
    onRefresh: () -> Unit,
    onQuote: (String) -> Unit,
) {
    var scopeMode by remember { mutableStateOf("task") } // task | turn
    var turnDiffCache by remember(taskId) { mutableStateOf<Map<String, List<DiffFile>>>(emptyMap()) }
    var turnDiffLoading by remember { mutableStateOf(false) }
    var turnDiffError by remember { mutableStateOf<String?>(null) }

    val omitted = state?.omitted ?: 0
    val segIdx = pickSegment(segs, omitted, turnStart)
    val selectedTurn = turns.lastOrNull()
    val guessedPaths = remember(segIdx, segs, state?.messages) {
        if (segIdx in segs.indices) segmentEdits(state?.messages.orEmpty(), segs[segIdx]) else emptyList()
    }

    LaunchedEffect(scopeMode, selectedTurn?.commandId) {
        if (scopeMode == "turn" && selectedTurn != null && selectedTurn.unavailable.isNullOrBlank() && selectedTurn.commandId !in turnDiffCache) {
            turnDiffLoading = true
            turnDiffError = null
            runCatching { client.repoTurnDiff(taskId, selectedTurn.commandId) }
                .onSuccess { res ->
                    if (res.ok) turnDiffCache = turnDiffCache + (selectedTurn.commandId to parseUnifiedDiff(res.text))
                    else turnDiffError = res.msg.ifBlank { tr("本轮 diff 获取失败", "Failed to load round diff") }
                }
                .onFailure { turnDiffError = it.message }
            turnDiffLoading = false
        }
    }

    val activeFiles: List<DiffFile> = when {
        scopeMode == "turn" && selectedTurn != null && selectedTurn.commandId in turnDiffCache -> turnDiffCache[selectedTurn.commandId].orEmpty()
        scopeMode == "turn" && guessedPaths.isNotEmpty() -> {
            val all = diffFiles.orEmpty()
            guessedPaths.mapNotNull { p -> all.firstOrNull { f -> f.path == p || p.endsWith("/${f.path}") || f.path.endsWith("/$p") } }
        }
        else -> diffFiles.orEmpty()
    }
    val stat = remember(activeFiles) { diffStatOf(activeFiles) }

    LazyColumn(
        Modifier.fillMaxWidth(),
        contentPadding = PaddingValues(bottom = 24.dp),
    ) {
        item(key = "changes-bar") {
            Row(
                Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 8.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                SingleChoiceSegmentedButtonRow(Modifier.weight(1f)) {
                    val modes = listOf("task" to tr("本任务", "Task"), "turn" to tr("最近一轮", "Latest round"))
                    modes.forEachIndexed { idx, (key, label) ->
                        SegmentedButton(
                            selected = scopeMode == key,
                            onClick = { scopeMode = key },
                            shape = SegmentedButtonDefaults.itemShape(idx, modes.size),
                            icon = {},
                            label = { Text(label, maxLines = 1) },
                        )
                    }
                }
                IconButton(onClick = onRefresh, enabled = !loading) {
                    Icon(Icons.Filled.Refresh, tr("刷新改动", "Refresh changes"))
                }
            }
        }
        if (repo != null) {
            item(key = "repo-meta") {
                val repoLine = buildList {
                    if (repo.branch.isNotEmpty()) add(repo.branch + if (repo.isWorktree) " · worktree" else "")
                    add(
                        when {
                            !repo.gitOk -> tr("git 状态读不出", "Git status unavailable")
                            repo.dirty > 0 -> tr("${repo.dirty} 个未提交", "${repo.dirty} uncommitted")
                            else -> tr("已全部提交", "All committed")
                        },
                    )
                    if (!repo.upstream) add(tr("未推送", "Not pushed"))
                    else if (repo.ahead > 0 || repo.behind > 0) add("↑${repo.ahead} ↓${repo.behind}")
                }.joinToString(" · ")
                Row(
                    Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 2.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Text(
                        repoLine,
                        style = MaterialTheme.typography.labelSmall,
                        fontFamily = FontFamily.Monospace,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                        modifier = Modifier.weight(1f),
                    )
                    if (stat.files > 0) {
                        Text(
                            "+${stat.add}",
                            style = MaterialTheme.typography.labelSmall,
                            fontFamily = FontFamily.Monospace,
                            color = ownwardColors.Success,
                            fontWeight = FontWeight.SemiBold,
                        )
                        Spacer(Modifier.width(6.dp))
                        Text(
                            "−${stat.del}",
                            style = MaterialTheme.typography.labelSmall,
                            fontFamily = FontFamily.Monospace,
                            color = ownwardColors.Danger,
                            fontWeight = FontWeight.SemiBold,
                        )
                    }
                }
            }
        }
        when {
            loading || (scopeMode == "turn" && turnDiffLoading) -> item(key = "loading") {
                Box(Modifier.fillMaxWidth().padding(32.dp), contentAlignment = Alignment.Center) {
                    CircularProgressIndicator(Modifier.size(24.dp), strokeWidth = 2.dp)
                }
            }
            repoErr != null -> item(key = "repo-err") {
                Text(repoErr, style = MaterialTheme.typography.bodySmall, color = ownwardColors.Danger, modifier = Modifier.padding(16.dp))
            }
            diffErr != null -> item(key = "diff-err") {
                Text(diffErr, style = MaterialTheme.typography.bodySmall, color = ownwardColors.Danger, modifier = Modifier.padding(16.dp))
            }
            scopeMode == "turn" && turnDiffError != null -> item(key = "turn-err") {
                Text(turnDiffError!!, style = MaterialTheme.typography.bodySmall, color = ownwardColors.Danger, modifier = Modifier.padding(16.dp))
            }
            activeFiles.isEmpty() -> item(key = "no-diff") {
                Text(
                    if (scopeMode == "turn") tr("最近一轮没有可展示的代码改动", "No code changes in the latest round")
                    else tr("工作区没有改动", "No changes in workspace"),
                    style = MaterialTheme.typography.bodyMedium,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    modifier = Modifier.padding(24.dp),
                )
            }
            else -> {
                if (scopeMode == "turn" && selectedTurn == null) {
                    item(key = "guess-note") {
                        Text(
                            tr("按对话中识别到的编辑记录筛选", "Filtered by edits seen in this round"),
                            style = MaterialTheme.typography.labelSmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                            modifier = Modifier.padding(horizontal = 16.dp, vertical = 4.dp),
                        )
                    }
                }
                items(activeFiles.size, key = { "df-${activeFiles[it].path}" }) { i ->
                    DiffFileCard(file = activeFiles[i], onQuote = onQuote)
                }
            }
        }
    }
}

@Composable
private fun DiffFileCard(file: DiffFile, onQuote: (String) -> Unit) {
    var open by remember { mutableStateOf(false) }
    var pickedLine by remember { mutableStateOf<DiffLine?>(null) }
    val expandable = file.hunks.isNotEmpty()
    Surface(
        shape = RoundedCornerShape(12.dp),
        color = ownwardColors.Surface2,
        border = BorderStroke(1.dp, ownwardColors.OutlineFaint),
        modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 4.dp),
    ) {
        Column {
            Row(
                Modifier
                    .fillMaxWidth()
                    .clickable(enabled = expandable) { open = !open }
                    .padding(horizontal = 12.dp, vertical = 10.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text(
                    file.path,
                    style = MaterialTheme.typography.bodySmall,
                    fontFamily = FontFamily.Monospace,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f),
                )
                Spacer(Modifier.width(8.dp))
                when {
                    file.binary -> Text(tr("二进制", "Binary"), style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                    file.untracked -> Text(tr("新文件", "Untracked"), style = MaterialTheme.typography.labelSmall, color = ownwardColors.Success)
                    else -> {
                        Text("+${file.add}", style = MaterialTheme.typography.labelSmall, fontFamily = FontFamily.Monospace, color = ownwardColors.Success)
                        Spacer(Modifier.width(4.dp))
                        Text("−${file.del}", style = MaterialTheme.typography.labelSmall, fontFamily = FontFamily.Monospace, color = ownwardColors.Danger)
                    }
                }
                if (expandable) {
                    Spacer(Modifier.width(4.dp))
                    Icon(
                        if (open) Icons.Filled.KeyboardArrowUp else Icons.Filled.KeyboardArrowDown,
                        contentDescription = null,
                        tint = ownwardColors.TextDim,
                        modifier = Modifier.size(16.dp),
                    )
                }
            }
            if (open) {
                file.hunks.forEach { hunk ->
                    HorizontalDivider(color = ownwardColors.OutlineFaint)
                    Text(
                        hunk.header,
                        style = MaterialTheme.typography.labelSmall,
                        fontFamily = FontFamily.Monospace,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                        modifier = Modifier.fillMaxWidth().background(ownwardColors.Surface3.copy(alpha = 0.5f)).padding(horizontal = 10.dp, vertical = 4.dp),
                    )
                    Column(Modifier.fillMaxWidth().horizontalScroll(rememberScrollState())) {
                        hunk.lines.forEach { line ->
                            val selected = pickedLine == line
                            val bg = when {
                                selected -> ownwardColors.Accent.copy(alpha = 0.22f)
                                line.t == '+' -> ownwardColors.Success.copy(alpha = 0.14f)
                                line.t == '-' -> ownwardColors.Danger.copy(alpha = 0.14f)
                                else -> Color.Transparent
                            }
                            val fg = when (line.t) {
                                '+' -> ownwardColors.Success
                                '-' -> ownwardColors.Danger
                                else -> MaterialTheme.colorScheme.onSurface
                            }
                            Row(
                                Modifier
                                    .fillMaxWidth()
                                    .background(bg)
                                    .clickable { pickedLine = if (selected) null else line }
                                    .padding(horizontal = 8.dp, vertical = 1.dp),
                            ) {
                                Text(
                                    (line.newNo ?: line.oldNo)?.toString()?.padStart(4) ?: "    ",
                                    fontFamily = FontFamily.Monospace,
                                    fontSize = 11.sp,
                                    color = MaterialTheme.colorScheme.onSurfaceVariant.copy(alpha = 0.7f),
                                )
                                Spacer(Modifier.width(8.dp))
                                Text(
                                    "${line.t}${line.text}",
                                    fontFamily = FontFamily.Monospace,
                                    fontSize = 11.sp,
                                    lineHeight = 16.sp,
                                    color = fg,
                                    softWrap = false,
                                )
                            }
                        }
                    }
                    Row(
                        Modifier.fillMaxWidth().padding(horizontal = 10.dp, vertical = 4.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        TextButton(
                            onClick = { onQuote(quoteDiffLine(file.path, pickedLine, hunk)) },
                            contentPadding = PaddingValues(horizontal = 8.dp, vertical = 2.dp),
                        ) {
                            Text(
                                if (pickedLine != null) tr("引用第 ${pickedLine!!.newNo ?: pickedLine!!.oldNo} 行到输入框", "Quote line ${pickedLine!!.newNo ?: pickedLine!!.oldNo}")
                                else tr("引用此块到输入框", "Quote hunk into composer"),
                                style = MaterialTheme.typography.labelSmall,
                            )
                        }
                    }
                }
            }
        }
    }
}

/* ---------------- 任务页（原 InfoSheet 整合） ---------------- */
@Composable
private fun TaskInfoSheetBody(
    client: OwnwardClient,
    state: AgentState?,
    detail: WorkItemDetailLite?,
    taskId: String,
    usage: ProvidersUsage?,
    allowFullAccess: Boolean,
    timezone: String?,
    infoRules: List<ApprovalRuleView>?,
    infoDecided: List<Decision>?,
    onOpenAssistant: (String) -> Unit,
    onOpenEngineSheet: () -> Unit,
    onSetMode: (String) -> Unit,
    onSetControl: (String) -> Unit,
    onRevokeRule: (ApprovalRuleView) -> Unit,
) {
    if (state == null) {
        Box(Modifier.fillMaxWidth().padding(32.dp), contentAlignment = Alignment.Center) {
            CircularProgressIndicator(Modifier.size(24.dp), strokeWidth = 2.dp)
        }
        return
    }
    val clipboard = LocalClipboardManager.current
    val currentProvider = agentProvider(state)
    val providerUsage = usage?.forProvider(currentProvider)
    val quotaText = usageLabel(providerUsage)
    val who = detail?.card?.let { whoName(it) }.orEmpty()
    val started = detail?.card?.startedAt ?: detail?.item?.startedAt

    Column(
        Modifier
            .fillMaxWidth()
            .verticalScroll(rememberScrollState())
            .padding(horizontal = 20.dp, vertical = 12.dp),
    ) {
        SheetKvRow(tr("任务号", "Task ID"), taskId, mono = true)
        detail?.assistantThread?.threadId?.takeIf { it.isNotBlank() }?.let { id ->
            OutlinedButton(onClick = { onOpenAssistant(id) }, modifier = Modifier.fillMaxWidth()) {
                Text(tr("查看主助手原话题", "Open original assistant chat"))
            }
        }
        if (who.isNotEmpty()) SheetKvRow(tr("角色 / 项目", "Role / Project"), who)
        SheetKvRow(tr("引擎配置", "Engine"), sessionIdentityLabel(state))
        if (state.cwd.isNotEmpty()) SheetKvRow(tr("工作目录", "Directory"), state.cwd, mono = true)
        if (!started.isNullOrEmpty()) SheetKvRow(tr("开始时间", "Started"), itemHeadSub(null, "", started, timezone))
        SheetKvRow(
            tr("控制权", "Control"),
            when (state.control) {
                "ownward" -> tr("ownward（可输入）", "ownward (can type)")
                "external" -> tr("桌面终端", "Desktop terminal")
                else -> tr("旁观（已释放输入权）", "Observing (input released)")
            },
        )
        state.ctxTokens?.let { SheetKvRow(tr("上下文", "Context"), "%.1fk".format(it / 1000.0)) }
        state.tokens?.let {
            val total = it.total ?: ((it.input ?: 0) + (it.output ?: 0))
            SheetKvRow("Token", "%.1fk".format(total / 1000.0))
        }
        if (currentProvider == "agy") {
            var text by remember(client) { mutableStateOf<String?>(null) }
            Poller(key = client) {
                val next = runCatching { client.agyUsage() }.getOrNull()
                text = if (next == null) tr("额度刷新失败", "Quota refresh failed") else agyUsageLabel(next.forProvider("agy"))
                60_000L
            }
            SheetKvRow(tr("AGY 额度", "AGY quota"), text ?: tr("加载中…", "Loading…"))
        } else if (quotaText != null) {
            SheetKvRow(
                tr("订阅额度", "Quota"),
                quotaText,
                valueColor = when (usageSeverity(providerUsage)) {
                    2 -> ownwardColors.Danger
                    1 -> ownwardColors.Warn
                    else -> MaterialTheme.colorScheme.onSurface
                },
            )
        }
        SheetKvRow(tr("最近活动", "Last activity"), timeAgo(state.lastActivityAt))

        // 快捷操作：切换引擎 / 接管控制权
        Row(
            Modifier.fillMaxWidth().padding(top = 12.dp),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            OutlinedButton(onClick = onOpenEngineSheet, modifier = Modifier.weight(1f)) {
                Text(tr("切换引擎 / 模型", "Switch engine / model"), maxLines = 1)
            }
            if (state.operability != "read-only") {
                when (state.control) {
                    "ownward" -> OutlinedButton(onClick = { onSetControl("release") }) { Text(tr("释放输入权", "Release input")) }
                    "observing" -> Button(onClick = { onSetControl("take") }) { Text(tr("接管输入", "Take over input")) }
                }
            }
        }

        // 审批档位 + 记住的规则 + 最近 10 条已决定
        Text(tr("审批档位", "Approval mode"), style = MaterialTheme.typography.titleSmall, modifier = Modifier.padding(top = 18.dp))
        val avail = modeAvailability(state.providerId ?: state.backend, state.operability, state.fullAccess, allowFullAccess)
        Row(Modifier.padding(top = 8.dp), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            APPROVAL_MODES.forEach { m ->
                val cur = (state.approvalMode ?: "ask") == m.mode
                val enabled = avail.can && !cur && (m.mode != "all-access" || avail.allAccess)
                if (cur) Button(onClick = {}, enabled = true) { Text(m.label) }
                else OutlinedButton(onClick = { onSetMode(m.mode) }, enabled = enabled) {
                    Text(m.label, color = if (modeIsDanger(m.mode) && enabled) ownwardColors.Danger else Color.Unspecified)
                }
            }
        }
        Text(
            if (!avail.can) avail.why else APPROVAL_MODES.firstOrNull { it.mode == (state.approvalMode ?: "ask") }?.explain.orEmpty(),
            style = MaterialTheme.typography.bodySmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
            modifier = Modifier.padding(top = 4.dp),
        )
        ApprovalInfoSection(infoRules, infoDecided, onRevoke = onRevokeRule)

        // 会话谱系与恢复命令
        if (state.lineage.isNotEmpty()) {
            Text(tr("会话谱系与恢复命令", "Session lineage and resume commands"), style = MaterialTheme.typography.titleSmall, modifier = Modifier.padding(top = 18.dp))
            state.lineage.forEach { entry ->
                val rows: List<Triple<String, String?, String?>> =
                    entry.previousRefs.map { Triple(tr("已被 /new 换掉", "Replaced by /new"), it.nativeRef, it.resume?.cmd) } +
                        listOf(Triple(if (entry.current) tr("当前", "Current") else tr("已接力${entry.reason?.let { "：$it" } ?: ""}", "Handed off${entry.reason?.let { ": $it" } ?: ""}"), entry.nativeRef, entry.resume?.cmd))
                rows.forEach { (label, ref, cmd) ->
                    val effortSuffix = entry.effort?.takeIf { it.isNotBlank() }?.let { tr(" · 深度 $it", " · depth $it") } ?: ""
                    Text(
                        tr(
                            "${entry.providerId} · $label · 模型 ${entry.model?.takeIf { it.isNotBlank() } ?: "默认"}$effortSuffix",
                            "${entry.providerId} · $label · model ${entry.model?.takeIf { it.isNotBlank() } ?: "default"}$effortSuffix",
                        ),
                        style = MaterialTheme.typography.labelSmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                        modifier = Modifier.padding(top = 8.dp, bottom = 4.dp),
                    )
                    if (ref.isNullOrBlank() || cmd.isNullOrBlank()) {
                        Text(tr("尚无原生会话 ID", "No native session ID yet"), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                    } else {
                        Surface(shape = MaterialTheme.shapes.small, color = MaterialTheme.colorScheme.surfaceVariant) {
                            Row(Modifier.padding(start = 12.dp), verticalAlignment = Alignment.CenterVertically) {
                                Text(cmd, style = MaterialTheme.typography.bodySmall, fontFamily = FontFamily.Monospace, maxLines = 2, modifier = Modifier.weight(1f))
                                TextButton(onClick = { clipboard.setText(AnnotatedString(cmd)) }) { Text(tr("复制", "Copy")) }
                            }
                        }
                    }
                }
            }
        }
        val resumeCmd = state.resume?.cmd?.takeIf { it.isNotBlank() && state.control == "observing" }
        if (resumeCmd != null) {
            Text(
                tr("在其他终端继续：", "Continue in another terminal:"),
                style = MaterialTheme.typography.labelSmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                modifier = Modifier.padding(top = 12.dp, bottom = 4.dp),
            )
            Surface(shape = MaterialTheme.shapes.small, color = MaterialTheme.colorScheme.surfaceVariant) {
                Row(Modifier.padding(start = 12.dp), verticalAlignment = Alignment.CenterVertically) {
                    Text(resumeCmd, style = MaterialTheme.typography.bodySmall, fontFamily = FontFamily.Monospace, modifier = Modifier.weight(1f))
                    TextButton(onClick = { clipboard.setText(AnnotatedString(resumeCmd)) }) { Text(tr("复制", "Copy")) }
                }
            }
        }
        Spacer(Modifier.height(24.dp))
    }
}

fun agyUsageLabel(usage: ProviderUsage?, now: Long = System.currentTimeMillis()): String {
    when (usage?.status) {
        "sign_in" -> return tr("请检查 agy 登录", "Check agy sign-in")
        "rate_limited" -> return tr("查询限频，稍后重试", "Rate limited. Try later")
        "failed" -> return tr("额度刷新失败", "Quota refresh failed")
        "unsupported" -> return tr("请检查 agy 版本和登录方式", "Check agy version and sign-in method")
        "ok" -> Unit
        else -> return tr("暂无额度数据", "No quota data")
    }
    val lines = usage.windows.mapNotNull { w ->
        val group = w.group?.takeIf { it == "Gemini" || it == "Claude/GPT" } ?: return@mapNotNull null
        val percent = w.percent?.takeIf { it in 0.0..100.0 } ?: return@mapNotNull null
        if (w.seconds != 604800L && w.seconds != 18000L) return@mapNotNull null
        if (w.resetsAt != null && (runCatching { java.time.Instant.parse(w.resetsAt).toEpochMilli() }.getOrNull() ?: 0) <= now) return@mapNotNull null
        val eta = usageEta(w.resetsAt, now)
        val pct = when {
            percent > 0 && percent < 1 -> "<1"
            percent > 99 && percent < 100 -> ">99"
            else -> Math.round(percent).toString()
        }
        val window = if (w.seconds == 604800L) tr("周", "Week") else "5h"
        "$group · $window $pct%" + (if (eta.isEmpty()) "" else tr("，$eta 后重置", ", resets in $eta"))
    }
    if (lines.isEmpty()) return tr("暂无额度数据", "No quota data")
    val updated = usage.fetchedAt?.let { " · " + timeAgoIso(it) }.orEmpty()
    return tr("已用", "Used") + updated + "\n" + lines.joinToString("\n")
}

@Composable
private fun SheetKvRow(label: String, value: String, mono: Boolean = false, valueColor: Color = MaterialTheme.colorScheme.onSurface) {
    Row(Modifier.fillMaxWidth().padding(vertical = 5.dp), verticalAlignment = Alignment.Top) {
        Text(label, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.width(88.dp))
        Text(
            value,
            style = MaterialTheme.typography.bodySmall,
            fontFamily = if (mono) FontFamily.Monospace else FontFamily.Default,
            color = valueColor,
            modifier = Modifier.weight(1f),
        )
    }
}
