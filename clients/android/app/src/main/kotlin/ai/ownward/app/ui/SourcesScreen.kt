package ai.ownward.app.ui

import ai.ownward.app.AppRoute
import ai.ownward.app.feedEntryAppRoute
import ai.ownward.app.data.FeedEntry
import ai.ownward.app.data.LarkChat
import ai.ownward.app.data.LarkMessage
import ai.ownward.app.data.OwnwardClient
import androidx.activity.compose.BackHandler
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
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBars
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.FilterChip
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Surface
import androidx.compose.material3.Tab
import androidx.compose.material3.TabRow
import androidx.compose.material3.Text
import androidx.compose.material3.TopAppBar
import androidx.compose.material3.TopAppBarDefaults
import androidx.compose.material3.pulltorefresh.PullToRefreshBox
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
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import ai.ownward.app.ui.theme.ownwardColors
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch

/**
 * 抽屉「来源」（V3 M3 第一版）：通知流（GET /api/feed?limit=50 + SSE `feed`）与飞书会话只读（/api/lark/chats、/api/lark/messages，
 * 同 web sources/）。邮件不做；飞书这里只读、不发。时间一律按 daemon 时区（/api/state.timezone）。
 * 逻辑（筛选 / 来源 chip / 已通知标 / 时间戳归一 / 会话分组）在 SourcesModel.kt，用例表对 web feed-model / lark-model。
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun SourcesScreen(
    client: OwnwardClient,
    onBack: (() -> Unit)? = null,
    onOpenObserve: (ccId: String?, taskId: String?) -> Unit = { _, _ -> },
    onOpenRoute: (AppRoute) -> Unit = {},
) {
    var tab by remember { mutableStateOf(0) }
    var timezone by remember { mutableStateOf<String?>(null) }
    var openChat by remember { mutableStateOf<LarkChat?>(null) }
    LaunchedEffect(client) { runCatching { client.state().timezone }.getOrNull()?.let { timezone = it } }

    openChat?.let { chat ->
        BackHandler { openChat = null }
        LarkChatView(client, chat, timezone, onBack = { openChat = null })
        return
    }

    Scaffold(
        containerColor = MaterialTheme.colorScheme.background,
        contentWindowInsets = WindowInsets.statusBars,
        topBar = {
            Column(Modifier.glassBar()) {
                TopAppBar(
                    title = { Text(tr("来源", "Sources"), fontWeight = FontWeight.Bold) },
                    navigationIcon = { if (onBack != null) IconButton(onClick = onBack) { Icon(Icons.AutoMirrored.Filled.ArrowBack, tr("返回", "Back")) } },
                    colors = TopAppBarDefaults.topAppBarColors(containerColor = Color.Transparent),
                )
                TabRow(selectedTabIndex = tab, containerColor = Color.Transparent) {
                    Tab(selected = tab == 0, onClick = { tab = 0 }, text = { Text(tr("通知流", "Feed")) })
                    Tab(selected = tab == 1, onClick = { tab = 1 }, text = { Text(tr("飞书", "Lark")) })
                    Tab(selected = tab == 2, onClick = { tab = 2 }, text = { Text(tr("外部会话", "External")) })
                }
            }
        },
    ) { padding ->
        Box(Modifier.fillMaxSize().padding(top = padding.calculateTopPadding())) {
            when (tab) {
                0 -> FeedTab(client, timezone, onOpenRoute = onOpenRoute)
                1 -> LarkTab(client, timezone, onOpen = { openChat = it })
                else -> ExternalSessionsTab(client, onOpenObserve = onOpenObserve)
            }
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun FeedTab(client: OwnwardClient, timezone: String?, onOpenRoute: (AppRoute) -> Unit) {
    var list by remember { mutableStateOf<List<FeedEntry>>(emptyList()) }
    var error by remember { mutableStateOf<String?>(null) }
    var loaded by remember { mutableStateOf(false) }
    var refreshing by remember { mutableStateOf(false) }
    var filter by remember { mutableStateOf(FeedFilter()) }
    val scope = rememberCoroutineScope()

    // /api/feed 是文件顺序（旧的在前），界面新的在前
    suspend fun load() {
        try { list = client.feed(50).reversed(); error = null } catch (e: Exception) { error = e.message ?: tr("通知流加载失败", "Failed to load the feed") }
        loaded = true
    }
    LaunchedEffect(client) { load() }
    LaunchedEffect(client) {
        while (isActive) {
            try {
                client.events().collect { (ev, data) ->
                    if (ev != "feed") return@collect
                    val e = runCatching { ai.ownward.app.data.AppJson.decodeFromString<FeedEntry>(data) }.getOrNull() ?: return@collect
                    list = mergeFeed(list, listOf(e))
                }
            } catch (e: Exception) {
                if (e is kotlinx.coroutines.CancellationException) throw e
            }
            delay(3000)
        }
    }

    val shown = filterFeed(list, filter)
    val now = System.currentTimeMillis()
    PullToRefreshBox(isRefreshing = refreshing, onRefresh = { scope.launch { refreshing = true; try { load() } finally { refreshing = false } } }) {
        LazyColumn(Modifier.fillMaxSize(), contentPadding = PaddingValues(bottom = LocalBottomBarPadding.current + 16.dp)) {
            item {
                Row(Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()).padding(horizontal = 12.dp, vertical = 6.dp),
                    horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                    listOf("all" to tr("全部", "All"), "notify" to tr("已通知", "Notified"), "log" to tr("仅记录", "Logged only")).forEach { (k, label) ->
                        FilterChip(selected = filter.kind == k, onClick = { filter = filter.copy(kind = k) }, label = { Text(label) })
                    }
                    Spacer(Modifier.width(6.dp))
                    sourceChips(list).forEach { src ->
                        val on = src in filter.sources
                        FilterChip(selected = on, onClick = { filter = filter.copy(sources = if (on) filter.sources - src else filter.sources + src) },
                            label = { Text(srcLabel(src) + if (src !in FEED_SOURCES) " $src" else "") })
                    }
                }
            }
            item { ErrorBanner(error) }
            if (loaded && shown.isEmpty() && error == null) item {
                Text(if (list.isEmpty()) tr("还没有通知", "No notifications yet") else tr("没有符合筛选的通知", "No notifications match the filter"), style = MaterialTheme.typography.bodyMedium,
                    color = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.padding(32.dp))
            }
            items(shown.size, key = { i -> feedKey(shown[i]) }) { i -> FeedRow(shown[i], now, timezone, onOpenRoute) }
        }
    }
}

@Composable
private fun sourceColor(src: String): Color = when (srcKey(src)) {
    "lark" -> Color(0xFF3370FF)
    "github" -> Color(0xFF6E7681)
    "gmail" -> Color(0xFFD93025)
    "stock" -> Color(0xFFE8A33D)
    "dispatch" -> Color(0xFF2DA44E)
    "heartbeat" -> Color(0xFF8250DF)
    else -> MaterialTheme.colorScheme.onSurfaceVariant
}

@Composable
private fun SourceBadge(src: String) {
    val c = sourceColor(src)
    // 定宽：「飞」「SYS」宽窄不一，正文才能左对齐成一列
    Box(Modifier.width(40.dp).background(c.copy(alpha = 0.15f), RoundedCornerShape(6.dp)).padding(vertical = 2.dp), contentAlignment = Alignment.Center) {
        Text(srcLabel(src), style = MaterialTheme.typography.labelSmall, color = c, fontWeight = FontWeight.SemiBold)
    }
}

/** 一行 = 来源图标 · 时间 · 一句话 · 已通知 / 仅记录标；有站内目标或链接的整行可点 */
@Composable
private fun FeedRow(e: FeedEntry, now: Long, timezone: String?, onOpenRoute: (AppRoute) -> Unit) {
    val uriHandler = LocalUriHandler.current
    val flag = feedFlag(e)
    val inAppRoute = feedEntryAppRoute(e)
    val link = if (inAppRoute == null) e.link?.takeIf { it.startsWith("http") } else null
    val clickable = inAppRoute != null || link != null
    Row(
        Modifier.fillMaxWidth()
            .then(
                if (clickable) {
                    Modifier.clickable {
                        if (inAppRoute != null) onOpenRoute(inAppRoute)
                        else if (link != null) runCatching { uriHandler.openUri(link) }
                    }
                } else {
                    Modifier
                }
            )
            .padding(horizontal = 12.dp, vertical = 6.dp),
        verticalAlignment = Alignment.Top,
    ) {
        SourceBadge(e.source)
        Spacer(Modifier.width(8.dp))
        Column(Modifier.weight(1f)) {
            Text(e.text, style = MaterialTheme.typography.bodyMedium, maxLines = 3)
            if (!e.detail.isNullOrBlank()) Text(e.detail, style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 2)
            Row(verticalAlignment = Alignment.CenterVertically) {
                Text(clockLabel(epochMsOfIso(e.ts), now, timezone), style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                Spacer(Modifier.width(8.dp))
                Text(flag.text, style = MaterialTheme.typography.labelSmall,
                    color = if (flag.notified) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.onSurfaceVariant)
                if (inAppRoute != null) {
                    Spacer(Modifier.width(8.dp))
                    Text(tr("查看 ›", "Open ›"), style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.primary)
                } else if (link != null) {
                    Spacer(Modifier.width(8.dp))
                    Text(tr("打开链接 ›", "Open link ›"), style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.primary)
                }
            }
        }
    }
}

private fun epochMsOfIso(s: String): Long = ai.ownward.app.data.epochMsOf(kotlinx.serialization.json.JsonPrimitive(s))

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun LarkTab(client: OwnwardClient, timezone: String?, onOpen: (LarkChat) -> Unit) {
    var chats by remember { mutableStateOf<List<LarkChat>>(emptyList()) }
    var error by remember { mutableStateOf<String?>(null) }
    var loaded by remember { mutableStateOf(false) }
    var refreshing by remember { mutableStateOf(false) }
    var mode by remember { mutableStateOf("all") }
    val scope = rememberCoroutineScope()
    suspend fun load() {
        try { chats = client.larkChats(); error = null } catch (e: Exception) { error = e.message ?: tr("飞书会话加载失败", "Failed to load Lark chats") }
        loaded = true
    }
    Poller(key = "sources-lark") { load(); 60_000L }

    val (pending, done) = splitChats(filterChats(chats, mode))
    val now = System.currentTimeMillis()
    PullToRefreshBox(isRefreshing = refreshing, onRefresh = { scope.launch { refreshing = true; try { load() } finally { refreshing = false } } }) {
        LazyColumn(Modifier.fillMaxSize(), contentPadding = PaddingValues(bottom = LocalBottomBarPadding.current + 16.dp)) {
            item {
                Row(Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 6.dp), horizontalArrangement = Arrangement.spacedBy(6.dp),
                    verticalAlignment = Alignment.CenterVertically) {
                    listOf("all" to tr("全部", "All"), "p2p" to tr("单聊", "Direct"), "group" to tr("群", "Group")).forEach { (k, label) ->
                        FilterChip(selected = mode == k, onClick = { mode = k }, label = { Text(label) })
                    }
                    Spacer(Modifier.weight(1f))
                    val n = unreadTotal(chats)
                    if (n > 0) Text(tr("未读 ", "Unread ") + badgeText(n), style = MaterialTheme.typography.labelSmall, color = ownwardColors.Warn)
                }
            }
            item { Text(tr("只读：回复请在飞书或网页工作台里发", "Read-only: reply in Lark or the web workspace"), style = MaterialTheme.typography.labelSmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.padding(horizontal = 16.dp)) }
            item { ErrorBanner(error) }
            if (loaded && chats.isEmpty() && error == null) item {
                Text(tr("没有会话", "No chats"), style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.padding(32.dp))
            }
            if (pending.isNotEmpty()) item { SectionHeader(tr("待处理", "To handle")) }
            items(pending.size, key = { i -> "p-" + pending[i].chat_id }) { i -> ChatRow(pending[i], now, timezone) { onOpen(pending[i]) } }
            if (done.isNotEmpty()) item { SectionHeader(tr("已处理", "Handled")) }
            items(done.size, key = { i -> "d-" + done[i].chat_id }) { i -> ChatRow(done[i], now, timezone) { onOpen(done[i]) } }
        }
    }
}

@Composable
private fun ChatRow(c: LarkChat, now: Long, timezone: String?, onClick: () -> Unit) {
    Row(Modifier.fillMaxWidth().clickable(onClick = onClick).padding(horizontal = 16.dp, vertical = 8.dp), verticalAlignment = Alignment.CenterVertically) {
        Column(Modifier.weight(1f)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Text(c.name.ifBlank { c.chat_id }, style = MaterialTheme.typography.bodyMedium, fontWeight = if (c.unread > 0) FontWeight.SemiBold else null, maxLines = 1,
                    modifier = Modifier.weight(1f, fill = false))
                if (c.mode != "p2p") { Spacer(Modifier.width(6.dp)); Text(tr("群", "Group"), style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant) }
            }
            if (c.last_text.isNotBlank()) Text((if (c.last_sender.isNotBlank()) c.last_sender + tr("：", ": ") else "") + c.last_text,
                style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 1)
        }
        Column(horizontalAlignment = Alignment.End) {
            Text(clockLabel(c.last_ts, now, timezone), style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
            if (c.unread > 0) Box(Modifier.background(ownwardColors.Danger, RoundedCornerShape(8.dp)).padding(horizontal = 6.dp)) {
                Text(badgeText(c.unread), style = MaterialTheme.typography.labelSmall, color = Color.White)
            }
        }
    }
}

/** 一个飞书会话的消息（只读）：时间正序，最新在底；60s 自刷 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun LarkChatView(client: OwnwardClient, chat: LarkChat, timezone: String?, onBack: () -> Unit) {
    var msgs by remember(chat.chat_id) { mutableStateOf<List<LarkMessage>>(emptyList()) }
    var error by remember(chat.chat_id) { mutableStateOf<String?>(null) }
    var loaded by remember(chat.chat_id) { mutableStateOf(false) }
    Poller(key = "lark-" + chat.chat_id) {
        try { msgs = client.larkMessages(chat.chat_id); error = null } catch (e: Exception) { error = e.message ?: tr("消息加载失败", "Failed to load messages") }
        loaded = true
        60_000L
    }
    val now = System.currentTimeMillis()
    Scaffold(
        containerColor = MaterialTheme.colorScheme.background,
        contentWindowInsets = WindowInsets.statusBars,
        topBar = {
            TopAppBar(
                title = { Text(chat.name.ifBlank { chat.chat_id }, fontWeight = FontWeight.Bold, maxLines = 1) },
                navigationIcon = { IconButton(onClick = onBack) { Icon(Icons.AutoMirrored.Filled.ArrowBack, tr("返回", "Back")) } },
                modifier = Modifier.glassBar(),
                colors = TopAppBarDefaults.topAppBarColors(containerColor = Color.Transparent),
            )
        },
    ) { padding ->
        LazyColumn(Modifier.fillMaxSize(), contentPadding = PaddingValues(top = padding.calculateTopPadding() + 4.dp, bottom = LocalBottomBarPadding.current + 16.dp)) {
            item { ErrorBanner(error) }
            if (loaded && msgs.isEmpty() && error == null) item {
                Text(tr("没有消息", "No messages"), color = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.padding(32.dp))
            }
            items(msgs.size, key = { i -> msgs[i].id }) { i ->
                val m = msgs[i]
                Column(Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 4.dp), horizontalAlignment = if (m.mine) Alignment.End else Alignment.Start) {
                    Text((if (m.mine) tr("我", "Me") else m.sender) + " · " + clockLabel(larkTsMs(m.ts), now, timezone),
                        style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                    Surface(shape = MaterialTheme.shapes.medium,
                        color = if (m.mine) MaterialTheme.colorScheme.primary.copy(alpha = 0.14f) else MaterialTheme.colorScheme.surface) {
                        MessageBody(m.text, Modifier.padding(horizontal = 10.dp, vertical = 6.dp)) {
                            InlineText(rememberInline(m.text, plain = true), style = MaterialTheme.typography.bodyMedium)
                        }
                    }
                }
            }
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun ExternalSessionsTab(client: OwnwardClient, onOpenObserve: (ccId: String?, taskId: String?) -> Unit) {
    var sessions by remember { mutableStateOf<List<ai.ownward.app.data.ObservedSession>>(emptyList()) }
    var terminalTasks by remember { mutableStateOf<List<ai.ownward.app.data.WorkTask>>(emptyList()) }
    var error by remember { mutableStateOf<String?>(null) }
    var loaded by remember { mutableStateOf(false) }
    var refreshing by remember { mutableStateOf(false) }
    val scope = rememberCoroutineScope()

    suspend fun load() {
        try {
            sessions = client.ccSessions()
            error = null
        } catch (e: Exception) {
            error = e.message ?: tr("外部会话加载失败", "Failed to load external sessions")
        }
        runCatching { client.tasks() }.onSuccess { list ->
            terminalTasks = list.filter { it.status == "running" && it.mode == "terminal" }
        }
        loaded = true
    }

    Poller(key = "sources-external") { load(); 30_000L }

    PullToRefreshBox(isRefreshing = refreshing, onRefresh = { scope.launch { refreshing = true; try { load() } finally { refreshing = false } } }) {
        LazyColumn(Modifier.fillMaxSize(), contentPadding = PaddingValues(bottom = LocalBottomBarPadding.current + 16.dp)) {
            item { ErrorBanner(error) }
            if (terminalTasks.isNotEmpty()) {
                item { SectionHeader(tr("运行中的终端任务", "Running terminal tasks")) }
                items(terminalTasks.size, key = { "term-" + terminalTasks[it].id }) { i ->
                    val t = terminalTasks[i]
                    EntityRow(
                        dot = ownwardColors.Success,
                        title = t.title?.ifBlank { null } ?: t.task,
                        sub = sessionSub(t.project, "terminal", timeAgoIso(t.startedAt)),
                    ) { onOpenObserve(t.ccSessionId, t.id) }
                }
            }
            if (sessions.isNotEmpty()) {
                item { SectionHeader(tr("本机 CLI 会话", "Local CLI sessions")) }
                val shown = sessions.take(40)
                items(shown.size, key = { "cc-" + shown[it].id }) { i ->
                    val s = shown[i]
                    val kind = when { s.isAgy -> "AGY"; s.isCodex -> "Codex"; else -> "Claude" }
                    EntityRow(
                        dot = if (s.active) ownwardColors.Success else MaterialTheme.colorScheme.onSurfaceVariant,
                        title = s.title.ifBlank { s.firstUser }.ifBlank { s.id },
                        sub = sessionSub(s.project.ifBlank { s.cwd }, kind, timeAgo(s.mtime)),
                    ) { onOpenObserve(s.id, null) }
                }
            }
            if (loaded && sessions.isEmpty() && terminalTasks.isEmpty() && error == null) {
                item {
                    Text(
                        tr("本机暂无外部 CLI 会话", "No external CLI sessions on this host"),
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                        modifier = Modifier.padding(32.dp),
                    )
                }
            }
        }
    }
}
