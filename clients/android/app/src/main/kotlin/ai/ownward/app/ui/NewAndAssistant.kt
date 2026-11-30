package ai.ownward.app.ui

import ai.ownward.app.data.ApiException
import ai.ownward.app.data.AgentRole
import ai.ownward.app.data.AskUserPick
import ai.ownward.app.data.AssistantActivity
import ai.ownward.app.data.AssistantMsg
import ai.ownward.app.data.AssistantResult
import ai.ownward.app.data.AssistantState
import ai.ownward.app.data.OwnwardClient
import ai.ownward.app.data.WorkItem
import ai.ownward.app.ui.theme.ownwardColors
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.rememberScrollState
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
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.filled.Add
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material3.Button
import androidx.compose.material3.CenterAlignedTopAppBar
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
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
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
        // 排序用的「最近派过活」：看板上同名角色的最近时间；拿不到就只按名字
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
                                c.key == "assistant" -> RoleAvatar("O", ASSISTANT_COLOR, solid = true)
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
            if (isAssistant) RoleAvatar("O", ASSISTANT_COLOR, solid = true, size = 56) else RoleAvatar(firstChar(name), roleColor(name, sub.substringBefore(" · ")), size = 56)
            Text(if (isAssistant) "Ownward" else name, style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.Bold)
            Text(
                if (isAssistant) tr("主助手 · 你说事，它派给合适的角色；拿不准找谁才问你", "Assistant · you say it, it hands it to the right role and only asks when unsure who") else tr("发给 $name · 直接派一个新任务", "To $name · dispatches a new task directly") + (if (sub.isNotEmpty()) "\n$sub" else ""),
                style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant,
                textAlign = androidx.compose.ui.text.style.TextAlign.Center,
            )
        }
    }
}

/* ---------------- 主助手页（最小版） ---------------- */
private val AS_FILTERS = listOf("all" to tr("全部", "All"), "run" to tr("在跑", "Running"), "ask" to tr("等你", "Needs you"), "new" to tr("新结论", "New result"))

/**
 * 主助手对话：GET /api/assistant 按「一件事一块」画（AssistantModel.asThreads）——你的一问、Ownward 的派发卡（点进那件事）、
 * 角色带回的结论（先露第一段）、选角色卡（→ POST /api/assistant/choose）、没处理完的「重发」。
 * 没有 SSE：正在安排、或有角色在答（了解情况在跑）时 1.5s 轮询，平时 10s。focusKey = ask 卡进来时定位的那一块。
 * 多角色编排阶段 1（web AssistantView 同口径）：每一问下面、回话上面一张「了解情况」卡（activity），对不上哪一问的进对话最末
 * 「其他了解情况」块；输入框上方一行「正在问 ERP…」；mode=simple 时页头一枚「简化模式」芯片。老 daemon 没这些字段：都不画。
 * ask_user 卡（askUser）：AskUserCard，提交 = POST /api/assistant/send 带 answers（同一张卡复用 clientMutationId）。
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
    var activeEngine by remember { mutableStateOf<ai.ownward.app.data.ActiveEngineResponse?>(null) }
    var showEngineSheet by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    var filter by rememberSaveable { mutableStateOf("all") }
    var input by rememberSaveable { mutableStateOf("") }
    var continuingKey by rememberSaveable { mutableStateOf<String?>(null) }
    var continuingTitle by rememberSaveable { mutableStateOf("") }
    var sending by remember { mutableStateOf(false) }
    // 这次打开前看到哪了：之后回来的结论标「新结论」（本页内存；进程重启后从「没打开过」算，不标新）
    val seenAt = remember { AssistantSeen.take() }
    val snackbar = remember { SnackbarHostState() }
    val scope = rememberCoroutineScope()
    val listState = rememberLazyListState()

    suspend fun refresh() {
        try { st = client.assistant(); error = null } catch (e: Exception) { if (e is CancellationException) throw e; error = e.message }
        runCatching { client.workItems() }.onSuccess { work = it.items }
        runCatching { client.topics() }.onSuccess { topics = it.topics }
        runCatching { client.activeEngine() }.getOrNull()?.takeIf { it.ok }?.let { activeEngine = it }
    }
    Poller(key = "assistant") {
        refresh()
        val activeTopic = topics.any { it.status == "open" || it.status == "verifying" }
        if (st?.busy?.isNotEmpty() == true || st?.activity?.any { it.state == "running" } == true || activeTopic) 1500L else 10_000L
    }
    val lookup = remember(work) { workTaskLookup(work) }
    val threads = remember(st) { asThreads(st) }
    val shown = st?.let { asFiltered(threads, it, filter, seenAt, lookup) }.orEmpty()
    val counts = st?.let { asCounts(threads, it, seenAt, lookup) }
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
    var focused by remember { mutableStateOf(false) }
    LaunchedEffect(shown.size, focusKey) {
        if (shown.isEmpty()) return@LaunchedEffect
        val fi = if (!focused && !focusKey.isNullOrEmpty()) shown.indexOfFirst { it.key == focusKey } else -1
        if (fi >= 0) { listState.scrollToItem(fi + 1); focused = true } else if (focusKey.isNullOrEmpty() || focused) listState.scrollToItem(shown.size)
    }

    fun post(block: suspend () -> AssistantResult, okMsg: String) {
        scope.launch {
            val r = try { block() } catch (e: ApiException) { AssistantResult(false, e.message ?: "") } catch (e: Exception) { if (e is CancellationException) throw e; AssistantResult(false, e.message ?: "") }
            snackbar.showSnackbar(if (r.ok) r.msg.ifBlank { okMsg } else r.msg.ifBlank { tr("没发出去", "Not sent") })
            refresh()
        }
    }
    // ask_user 卡上「提交」：同一张卡没回包再点复用同一个 clientMutationId，成功才换；「这张卡已经答过了」也算成功
    val answer: suspend (String, String, List<AskUserPick>) -> Boolean = { askId, text, picks ->
        val r = try { client.assistantAnswer(text, askId, picks, AskMutationIds.take(askId)) }
            catch (e: Exception) { if (e is CancellationException) throw e; AssistantResult(false, e.message ?: "") }
        if (r.ok) { AskMutationIds.done(askId); filter = "all" }
        val note = if (r.ok) (if (r.msg == ASK_ALREADY_ANSWERED) tr("这张卡已经答过了", "This card was already answered") else tr("已提交", "Submitted"))
            else r.msg.ifBlank { tr("没发出去", "Not sent") }
        scope.launch { snackbar.showSnackbar(note) }   // 不等提示消失：卡要马上锁住
        refresh()
        r.ok
    }
    fun send() {
        val text = input.trim()
        if (text.isEmpty() || sending) return
        sending = true
        scope.launch {
            try {
                val r = client.assistantSend(text, "m-" + java.util.UUID.randomUUID(), threadId = continuingKey)
                if (r.ok) { input = ""; continuingKey = null; continuingTitle = ""; filter = "all" } else snackbar.showSnackbar(r.msg.ifBlank { tr("没发出去", "Not sent") })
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
                        Row(verticalAlignment = Alignment.CenterVertically) {
                            RoleAvatar("O", ASSISTANT_COLOR, solid = true, size = 28)
                            Spacer(Modifier.width(8.dp))
                            Column {
                                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                                    Text("Ownward", style = MaterialTheme.typography.titleSmall)
                                    if (st?.mode == "simple") SimpleModeChip()
                                }
                                Text(tr("主助手 · 你说事，它派给合适的角色", "Assistant · you say it, it hands it to the right role"), style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 1)
                            }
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
                Row(
                    Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()).padding(horizontal = 12.dp, vertical = 2.dp),
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    FilterChip(
                        selected = false,
                        onClick = { showEngineSheet = true },
                        label = { Text(globalEnginePillLabel(activeEngine) + " ▾", style = MaterialTheme.typography.labelSmall) },
                    )
                    if (threads.isNotEmpty() && counts != null) {
                        AS_FILTERS.forEach { (k, label) ->
                            val c = when (k) { "all" -> counts.all; "run" -> counts.run; "ask" -> counts.ask; else -> counts.new }
                            FilterChip(selected = filter == k, enabled = k == "all" || c > 0, onClick = { filter = if (filter == k) "all" else k },
                                label = { Text(if (k == "all") tr("全部 $c 件", "All $c") else "$label $c", style = MaterialTheme.typography.labelSmall) })
                        }
                    }
                }
                ErrorBanner(if (st != null && error != null) tr("刷新失败，下面是上一次拿到的内容：$error", "Refresh failed; showing the last loaded content: $error") else null)
            }
        },
        bottomBar = {
            Column(Modifier.padding(bottom = if (onBack == null) LocalBottomBarPadding.current else 0.dp)) {
                // 输入框上方一行：现在还在问的角色（整份 activity，不分块）
                if (asking.isNotEmpty()) Text(
                    tr("正在问 ${joinNames(asking)}…", "Asking ${joinNames(asking)}…"),
                    style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.onSurfaceVariant,
                    modifier = Modifier.fillMaxWidth().glassBar().padding(horizontal = 22.dp, vertical = 4.dp)
                        .semantics { liveRegion = LiveRegionMode.Polite },
                )
                if (!continuingKey.isNullOrEmpty()) Row(
                    Modifier.fillMaxWidth().glassBar().padding(horizontal = 16.dp, vertical = 4.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Text(tr("正在续", "Continuing"), style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.primary, fontWeight = FontWeight.SemiBold)
                    Text(continuingTitle, style = MaterialTheme.typography.bodySmall, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f))
                    TextButton(onClick = { continuingKey = null; continuingTitle = "" }) { Text(tr("取消", "Cancel")) }
                }
                OwnwardComposer(
                    input = input, onInput = { input = it }, pendingImages = emptyList(), onRemoveImage = {}, onPickImages = null,
                    canSend = !sending, busy = sending,
                    placeholder = if (!continuingKey.isNullOrEmpty()) tr("接着「$continuingTitle」说…", "Continue “$continuingTitle”…") else tr("跟 Ownward 说要办的事", "Tell Ownward what needs doing"),
                    onSend = ::send,
                )
            }
        },
    ) { padding ->
        LazyColumn(
            Modifier.fillMaxSize().hazeContent(), state = listState,
            contentPadding = PaddingValues(top = padding.calculateTopPadding() + 8.dp, bottom = padding.calculateBottomPadding() + 8.dp),
        ) {
            item(key = "top") {
                when {
                    st == null -> Hint(error?.let { tr("主助手暂时无法载入：$it", "The assistant couldn't load: $it") } ?: tr("正在载入…", "Loading…"))
                    threads.isEmpty() -> Hint(tr("说一句要办的事，比如「派发弹窗的最近目录排序不对，改一下」。它会交给对应的角色，派出去的任务在这里能看到进展。", "Say what needs doing, e.g. “The recent-folder order in the dispatch dialog is wrong, fix it.” It hands it to the right role, and you can follow the dispatched tasks here."))
                    shown.isEmpty() -> Hint(tr("这一类现在没有", "Nothing in this category right now"))
                }
            }
            val s = st
            if (s != null) items(shown.size, key = { "b-" + shown[it].key }) { i ->
                val ids = threadDispatchedIds[shown[i].key].orEmpty()
                val blockTopics = topics.filter { it.masterTaskId in ids }
                AsBlock(
                    g = shown[i], st = s, seenAt = seenAt, lookup = lookup, work = work, focus = shown[i].key == focusKey || shown[i].key == continuingKey,
                    consults = consults.byThread[shown[i].key].orEmpty(), topics = blockTopics, onAnswer = answer,
                    onContinue = { g ->
                        continuingKey = g.key
                        continuingTitle = (g.user?.text ?: g.items.firstOrNull()?.text ?: "").lineSequence().firstOrNull { it.isNotBlank() }?.trim()?.take(36).orEmpty()
                    },
                    onOpenTask = onOpenTask,
                    onChoose = { askId, roleId -> post({ client.assistantChoose(askId, roleId) }, tr("已派出", "Dispatched")) },
                    // 按 id 重发：m.text 可能是截短版（长材料只下发开头），原文由服务端从线程里取
                    onResend = { m -> post({ client.assistantSend(m.text, "m-" + java.util.UUID.randomUUID(), resendOf = m.id) }, tr("已重发", "Resent")) },
                    onSelfDispatch = onSelfDispatch,
                )
            }
            if (st?.busy?.isNotEmpty() == true) item(key = "busy") {
                Row(Modifier.padding(horizontal = 16.dp, vertical = 8.dp), verticalAlignment = Alignment.CenterVertically) {
                    ThinkingDots()
                    Text(tr("正在安排 · 看看交给谁", "Arranging · deciding who takes it"), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.padding(start = 10.dp))
                }
            }
            // 对不上哪一问的 consult：独立一块画在对话最末（不借正在安排的那句，那句忙完它们就没处挂了）
            if (st != null && consults.other.isNotEmpty()) item(key = "consult-other") {
                Box(Modifier.padding(horizontal = 12.dp, vertical = 6.dp)) { ConsultCard(consults.other, other = true) }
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
    if (showEngineSheet) {
        EngineTupleSheet(
            client = client,
            mode = EngineSheetMode.GlobalDefault(
                current = activeEngine,
                onApplied = { activeEngine = it },
            ),
            onDismiss = { showEngineSheet = false },
        )
    }
}

/** 「新结论」的看到哪了：进程内记一份（web 用 localStorage；手机端先不落盘，冷启动不标新） */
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
private fun AsBlock(
    g: AsThread, st: AssistantState, seenAt: String, lookup: TaskLookup, work: List<WorkItem>, focus: Boolean,
    consults: List<AssistantActivity>, topics: List<ai.ownward.app.data.TopicView>,
    onAnswer: suspend (askId: String, text: String, picks: List<AskUserPick>) -> Boolean,
    onContinue: (AsThread) -> Unit,
    onOpenTask: (String) -> Unit, onChoose: (String, String) -> Unit, onResend: (AssistantMsg) -> Unit, onSelfDispatch: () -> Unit,
) {
    val s = asThreadState(g, st, lookup)
    val tone = when (s.key) { "run" -> ownwardColors.Success; "ask" -> ownwardColors.Warn; "bad" -> ownwardColors.Danger; else -> MaterialTheme.colorScheme.onSurfaceVariant }
    val resolved = st.resolvedAsks.toSet()
    val turns = if (g.turns.isNotEmpty()) g.turns else listOf(AsTurn(g.key, g.user, g.items, g.lastTs))
    Surface(
        shape = RoundedCornerShape(14.dp),
        color = ownwardColors.Surface1,
        border = BorderStroke(1.dp, if (focus) MaterialTheme.colorScheme.primary else ownwardColors.OutlineFaint),
        modifier = Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 6.dp),
    ) {
        Column(Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                Text(s.label, style = MaterialTheme.typography.labelSmall, color = tone,
                    modifier = Modifier.background(tone.copy(alpha = 0.12f), RoundedCornerShape(6.dp)).padding(horizontal = 6.dp, vertical = 2.dp))
                if (asIsNew(g, seenAt)) Text(tr("新结论", "New result"), style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.primary, fontWeight = FontWeight.Bold)
                if (turns.size > 1) Text(tr("${turns.size} 轮", "${turns.size} turns"), style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                Spacer(Modifier.weight(1f))
                if (g.lastTs.isNotEmpty()) Text(timeAgoIso(g.lastTs), style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                if (g.user != null) TextButton(onClick = { onContinue(g) }) { Text(tr("接着说", "Follow up"), style = MaterialTheme.typography.labelSmall) }
            }
            if (consults.isNotEmpty()) ConsultCard(consults)
            topics.forEach { tp -> TopicCard(tp, work, onOpenTask) }
            turns.forEachIndexed { idx, turn ->
                if (idx > 0) Box(Modifier.fillMaxWidth().height(1.dp).background(ownwardColors.OutlineFaint))
                val u = turn.user
                if (u != null) {
                    Surface(shape = RoundedCornerShape(12.dp), color = ownwardColors.UserBubble) {
                        Text(u.text, style = MaterialTheme.typography.bodyMedium, maxLines = 6, overflow = TextOverflow.Ellipsis, modifier = Modifier.padding(horizontal = 12.dp, vertical = 8.dp))
                    }
                    if (u.id in st.orphans) Row(verticalAlignment = Alignment.CenterVertically) {
                        Text(tr("这句没处理完（daemon 重启了）", "This one wasn't finished (the daemon restarted)"), style = MaterialTheme.typography.bodySmall, color = ownwardColors.Danger, modifier = Modifier.weight(1f))
                        OutlinedButton(onClick = { onResend(u) }) { Text(tr("重发", "Resend")) }
                    }
                } else if (idx == 0) {
                    Text(tr("较早的一问（已不在最近的记录里）", "An earlier question (no longer in the recent history)"), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                }
                turn.items.forEach { m ->
                when {
                    m.error -> Text(m.text, style = MaterialTheme.typography.bodySmall, color = ownwardColors.Danger)
                    m.report != null -> AsReport(m, onOpenTask)
                    else -> Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                        // 谁说的一行（mode=simple 的回话在这里标芯片）；正文按 markdown 画、长按可选字（web Md / iOS 同口径）；有 ask_user 卡只画卡
                        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                            Text("Ownward", style = MaterialTheme.typography.labelMedium, fontWeight = FontWeight.Bold, color = MaterialTheme.colorScheme.onSurfaceVariant)
                            if (m.mode == "simple") SimpleModeChip()
                        }
                        val askUser = m.askUser
                        if (askUser != null) AskUserCard(askUser) { text, picks -> onAnswer(askUser.id, text, picks) }
                        else if (m.text.isNotBlank()) SelectionContainer { MarkdownText(m.text) }
                        m.dispatch?.let { d ->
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
            Row(verticalAlignment = Alignment.CenterVertically) {
                if (f.folded || open) TextButton(onClick = { open = !open }) { Text(if (open) tr("收起", "Collapse") else tr("展开全文", "Show all"), style = MaterialTheme.typography.labelSmall) }
                if (r.truncated) Text(tr("内容较长，这里只有前面一部分", "This is long; only the beginning is shown here"), style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                Spacer(Modifier.weight(1f))
                TextButton(onClick = { onOpenTask(r.taskId) }) { Text(tr("打开完整会话 ›", "Open full session ›"), style = MaterialTheme.typography.labelSmall) }
            }
        }
    }
}
