package ai.ownward.app

import ai.ownward.app.data.DEFAULT_TOP_LEVEL_ROOT
import ai.ownward.app.data.ServerConfig
import ai.ownward.app.data.ServerProfileException
import ai.ownward.app.data.ServerRegistrySnapshot
import ai.ownward.app.data.UpdatePolicy
import ai.ownward.app.data.WorkItem
import ai.ownward.app.data.WorkSnapshotOrder
import ai.ownward.app.data.normalizeTopLevelRoot
import ai.ownward.app.ui.ApprovalBar
import ai.ownward.app.ui.ApprovalBottomSheet
import ai.ownward.app.ui.ApprovalCenter
import ai.ownward.app.ui.AssistantScreen
import ai.ownward.app.ui.ChatInboxScreen
import ai.ownward.app.ui.ChatInboxState
import ai.ownward.app.ui.DispatchScreen
import ai.ownward.app.ui.DraftScreen
import ai.ownward.app.ui.LocalBottomBarPadding
import ai.ownward.app.ui.LocalHazeState
import ai.ownward.app.ui.MoreScreen
import ai.ownward.app.ui.NewPickerSheet
import ai.ownward.app.ui.NoteDetailScreen
import ai.ownward.app.ui.NotesScreen
import ai.ownward.app.ui.ObserveScreen
import ai.ownward.app.ui.Poller
import ai.ownward.app.ui.RoleHubScreen
import ai.ownward.app.ui.RolesScreen
import ai.ownward.app.ui.SettingsScreen
import ai.ownward.app.ui.SetupScreen
import ai.ownward.app.ui.SourcesScreen
import ai.ownward.app.ui.TaskDetailScreen
import ai.ownward.app.ui.TodayScreen
import ai.ownward.app.ui.UnifiedNextScreen
import ai.ownward.app.ui.UpdateBottomPill
import ai.ownward.app.ui.UpdateBottomSheet
import ai.ownward.app.ui.WorkScreen
import ai.ownward.app.ui.glassBar
import ai.ownward.app.ui.needsYouBadgeCount
import ai.ownward.app.ui.pendingKey
import ai.ownward.app.ui.signoffActionIds
import ai.ownward.app.ui.theme.OwnwardTheme
import ai.ownward.app.ui.theme.ownwardColors
import ai.ownward.app.ui.tr
import android.net.Uri
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.slideInVertically
import androidx.compose.animation.slideOutVertically
import androidx.compose.foundation.background
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.runtime.DisposableEffect
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.Chat
import androidx.compose.material.icons.filled.Apps
import androidx.compose.material.icons.filled.Today
import androidx.compose.material.icons.filled.Work
import androidx.compose.material3.Badge
import androidx.compose.material3.BadgedBox
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.NavigationBar
import androidx.compose.material3.NavigationBarItem
import androidx.compose.material3.NavigationBarItemDefaults
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import androidx.navigation.NavHostController
import androidx.navigation.NavType
import androidx.navigation.compose.NavHost
import androidx.navigation.compose.composable
import androidx.navigation.compose.currentBackStackEntryAsState
import androidx.navigation.compose.rememberNavController
import androidx.navigation.navArgument
import dev.chrisbanes.haze.HazeState
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch

class MainActivity : ComponentActivity() {
    private val pendingLink = mutableStateOf<String?>(null)

    override fun onCreate(savedInstanceState: Bundle?) {
        enableEdgeToEdge()
        super.onCreate(savedInstanceState)
        if (savedInstanceState == null) pendingLink.value = intent?.data?.toString()
        setContent {
            OwnwardTheme {
                Root(
                    restoringActivityState = savedInstanceState != null,
                    link = pendingLink.value,
                    onLinkConsumed = { pendingLink.value = null },
                )
            }
        }
    }

    override fun onNewIntent(intent: android.content.Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        intent.data?.toString()?.let { pendingLink.value = it }
    }
}

@Composable
private fun Root(restoringActivityState: Boolean, link: String?, onLinkConsumed: () -> Unit) {
    val app = LocalContext.current.applicationContext as App
    val registry by app.settings.registry.collectAsState(initial = null)
    var topLevelRoot by remember { mutableStateOf<String?>(null) }
    var reopenSettingsAfterSwitch by remember { mutableStateOf(false) }
    LaunchedEffect(app.settings) {
        try {
            app.settings.ensureMigrated()
        } catch (e: ServerProfileException.SecureStorage) {
            // 原有档案仍可读取，下一次启动重试迁移。
            android.widget.Toast.makeText(app, e.message, android.widget.Toast.LENGTH_LONG).show()
        }
        if (topLevelRoot == null) topLevelRoot = app.settings.topLevelRoot.first()
    }
    val reg = registry
    when {
        reg == null || topLevelRoot == null -> Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
            CircularProgressIndicator()
        }
        !reg.activeConfig.configured -> {
            LaunchedEffect(Unit) {
                app.clearCachedClient()
                reopenSettingsAfterSwitch = false
            }
            SetupScreen(
                settings = app.settings,
                savedProfiles = reg.profiles,
                savedTokens = reg.tokens,
            )
        }
        else -> androidx.compose.runtime.key(reg.activeConfig) {
            MainShell(
                app = app,
                config = reg.activeConfig,
                registry = reg,
                initialTopLevelRoot = topLevelRoot!!,
                restoringActivityState = restoringActivityState,
                link = link,
                onLinkConsumed = onLinkConsumed,
                startOnSettings = reopenSettingsAfterSwitch,
                onConsumedStartOnSettings = { reopenSettingsAfterSwitch = false },
                onDeviceSwitchedFromSettings = { reopenSettingsAfterSwitch = true },
            )
        }
    }
}

private data class Tab(val route: String, val label: String, val icon: @Composable () -> Unit)

/** V4 定稿的底部四个 tab：会话（默认首页）/ 事项 / 今日 / 更多 */
internal val TAB_ROUTES = listOf("assistant", "work", "today", "more")

internal fun topLevelRootForRoute(route: String?): String? = when (route) {
    "assistant", ASSISTANT_ROUTE -> "assistant"
    "work", "dispatch", "dispatchRole/{role}",
    "task/{id}", TASK_ROUTE, "observe?id={id}&task={task}", DRAFT_ROUTE -> "work"
    "today" -> "today"
    "more", "roles", "roleHub/{role}", "notes", "noteDetail?path={path}", "sources", "settings" -> "more"
    else -> null
}

internal const val TASK_ROUTE = "task/{id}?thread={thread}&view={view}&focus={focus}"
internal const val ASSISTANT_ROUTE = "assistant/thread/{focus}"
internal const val DRAFT_ROUTE = "draft?target={target}&name={name}&sub={sub}"

internal fun navigationGraphRoot(initialTopLevelRoot: String): String =
    normalizeTopLevelRoot(initialTopLevelRoot)

@Composable
private fun MainShell(
    app: App,
    config: ServerConfig,
    registry: ServerRegistrySnapshot,
    initialTopLevelRoot: String,
    @Suppress("UNUSED_PARAMETER") restoringActivityState: Boolean,
    link: String?,
    onLinkConsumed: () -> Unit,
    startOnSettings: Boolean,
    onConsumedStartOnSettings: () -> Unit,
    onDeviceSwitchedFromSettings: () -> Unit,
) {
    val nav: NavHostController = rememberNavController()
    val client = app.client(config)
    val chats = remember(client) { ChatInboxState(client) }
    val graphRoot = navigationGraphRoot(initialTopLevelRoot)
    val approvalCenter = remember(client) { ApprovalCenter(client) }
    val badgeOrder = remember(client) { WorkSnapshotOrder(polling = true) }
    var badgeItems by remember(client) { mutableStateOf<List<WorkItem>>(emptyList()) }
    val pendingSessionIds = remember(approvalCenter.pending) {
        approvalCenter.pending.map { it.pendingKey }
    }
    val totalNeeds = remember(badgeItems, pendingSessionIds) { needsYouBadgeCount(badgeItems, pendingSessionIds) }

    val updateState by app.updater.state.collectAsState()
    val tabs = listOf(
        Tab("assistant", tr("会话", "Chats")) { Icon(Icons.AutoMirrored.Filled.Chat, null) },
        Tab("work", tr("事项", "Work")) {
            BadgedBox(badge = { if (totalNeeds > 0) Badge(containerColor = ownwardColors.Warn, contentColor = ownwardColors.Bg) { Text(totalNeeds.toString()) } }) {
                Icon(Icons.Filled.Work, null)
            }
        },
        Tab("today", tr("今日", "Today")) { Icon(Icons.Filled.Today, null) },
        Tab("more", tr("更多", "More")) {
            BadgedBox(
                badge = {
                    if (updateState.showMoreBadge) {
                        Box(Modifier.size(7.dp).background(ownwardColors.Accent, CircleShape))
                    }
                },
            ) {
                Icon(Icons.Filled.Apps, null)
            }
        },
    ).also { check(it.map(Tab::route) == TAB_ROUTES) }

    var pendingDraftKey by remember { mutableStateOf<String?>(null) }

    val navigateAppRoute: (AppRoute) -> Unit = { parsed ->
        if (parsed is AppRoute.TodayDraft) pendingDraftKey = parsed.draftKey
        val route = appRouteNav(parsed)
        if (route in TAB_ROUTES) nav.navigate(route) {
            popUpTo(graphRoot) { saveState = true }
            launchSingleTop = true
            restoreState = true
        } else nav.navigate(route)
    }

    LaunchedEffect(startOnSettings) {
        if (startOnSettings) {
            onConsumedStartOnSettings()
            nav.navigate("more") {
                popUpTo(graphRoot) { saveState = true }
                launchSingleTop = true
                restoreState = true
            }
            nav.navigate("settings") { launchSingleTop = true }
        }
    }

    val useUnifiedNext by app.settings.useUnifiedNextWorkbench.collectAsState(initial = false)
    var pendingNextWebPath by remember { mutableStateOf<String?>(null) }

    LaunchedEffect(link, useUnifiedNext) {
        val l = link ?: return@LaunchedEffect
        val parsed = parseAppLink(l)
        if (useUnifiedNext && parsed != null) {
            pendingNextWebPath = when (parsed) {
                AppRoute.Today -> "/next?tab=today"
                is AppRoute.TodayDraft -> "/next?tab=today&draft=" + navEnc(parsed.draftKey)
                is AppRoute.Decision -> "/next?tab=work&item=" + navEnc(parsed.taskId)
                is AppRoute.Item -> "/next?tab=work&item=" + navEnc(parsed.id)
            }
            onLinkConsumed()
        } else {
            parsed?.let(navigateAppRoute)
            onLinkConsumed()
        }
    }

    val backStack by nav.currentBackStackEntryAsState()
    val currentRoute = backStack?.destination?.route
    val currentTopLevelRoot = topLevelRootForRoute(currentRoute)
    LaunchedEffect(currentTopLevelRoot) {
        currentTopLevelRoot?.let { app.settings.saveTopLevelRoot(it) }
    }
    val showBottomBar = currentRoute in tabs.map { it.route }
    val hazeState = remember { HazeState() }
    val scope = rememberCoroutineScope()
    var showApprovalSheet by remember { mutableStateOf(false) }
    var showNewSheet by remember { mutableStateOf(false) }
    val context = LocalContext.current
    val suppressedTaskId = if (!useUnifiedNext && currentRoute == TASK_ROUTE) backStack?.arguments?.getString("id") else null
    val currentSuppressed by androidx.compose.runtime.rememberUpdatedState(suppressedTaskId)
    LaunchedEffect(client) {
        while (true) {
            try {
                client.events().collect { (ev, data) ->
                    if (ev != "decision") return@collect
                    val fresh = approvalCenter.onDecisionEvent(data) ?: return@collect
                    if (fresh.workItemId == "" && (fresh.taskId == currentSuppressed || fresh.sessionId == currentSuppressed)) return@collect
                    notifyNewDecision(context, ai.ownward.app.ui.pendingSentence(fresh))
                }
            } catch (e: Exception) {
                if (e is kotlinx.coroutines.CancellationException) throw e
            }
            kotlinx.coroutines.delay(3000)
        }
    }

    if (useUnifiedNext) {
        UnifiedNextScreen(
            client = client,
            config = config,
            pendingWebPath = pendingNextWebPath,
            onConsumedPendingWebPath = { pendingNextWebPath = null },
            onExitToLegacy = { target ->
                scope.launch {
                    app.settings.setUseUnifiedNextWorkbench(false)
                }
                val item = target.item.orEmpty()
                val dest = when (target.tab) {
                    "today" -> "today"
                    "roles" -> "roles"
                    "notes" -> "notes"
                    "settings" -> "settings"
                    "plugins" -> if (item == "sources") "sources" else "more"
                    "more" -> "more"
                    else -> when {
                        item.startsWith("role:") || item == "roles" -> "roles"
                        item.startsWith("as:") -> assistantRoute(item.removePrefix("as:"))
                        item.isNotEmpty() && item != "assistant" && !item.startsWith("new:") && !item.startsWith("pr:") ->
                            appRouteNav(AppRoute.Item(item, "chat"))
                        else -> "assistant"
                    }
                }
                if (dest in TAB_ROUTES) {
                    nav.navigate(dest) {
                        popUpTo(graphRoot) { saveState = true }
                        launchSingleTop = true
                        restoreState = true
                    }
                } else if (dest.startsWith("task/") || dest.startsWith("assistant/")) {
                    val root = if (dest.startsWith("task/")) "work" else "assistant"
                    nav.navigate(root) {
                        popUpTo(graphRoot) { saveState = true }
                        launchSingleTop = true
                        restoreState = true
                    }
                    nav.navigate(dest) { launchSingleTop = true }
                } else {
                    nav.navigate("more") {
                        popUpTo(graphRoot) { saveState = true }
                        launchSingleTop = true
                        restoreState = true
                    }
                    nav.navigate(dest) { launchSingleTop = true }
                }
            },
        )
        return
    }

    Poller(key = "main-approval-center") { approvalCenter.tick() }
    Poller(key = "main-work-badge") {
        val request = badgeOrder.beginRequest()
        runCatching { client.workItems() }.onSuccess { payload ->
            if (badgeOrder.receive(payload, request) == WorkSnapshotOrder.Result.APPLY) badgeItems = payload.items
        }
        30_000L
    }

    val visibleApprovals = remember(approvalCenter.pending, suppressedTaskId) {
        approvalCenter.pending.filter { it.workItemId != "" || (it.taskId != suppressedTaskId && it.sessionId != suppressedTaskId) }
    }
    val lifecycleOwner = LocalLifecycleOwner.current
    LaunchedEffect(client) {
        kotlinx.coroutines.delay(3_000L)
        app.updater.checkSilentlyIfDue(client)
    }
    DisposableEffect(lifecycleOwner, client) {
        val observer = LifecycleEventObserver { _, event ->
            if (event == Lifecycle.Event.ON_RESUME) app.updater.checkSilentlyIfDue(client)
        }
        lifecycleOwner.lifecycle.addObserver(observer)
        onDispose { lifecycleOwner.lifecycle.removeObserver(observer) }
    }
    val updateCode = updateState.release?.versionCode
    var pillVisible by remember(updateCode) { mutableStateOf(false) }
    val updateObscured = showApprovalSheet || showNewSheet || updateState.sheetOpen
    val canShowPill = UpdatePolicy.shouldShowBottomPill(
        release = updateState.release,
        localCode = updateState.localCode,
        dismissedCode = updateState.dismissedCode,
        promptedCode = updateState.promptedCode,
        isTopLevelTab = showBottomBar,
        hasVisibleApprovals = visibleApprovals.isNotEmpty(),
        hasOpenModal = updateObscured,
    )
    // 已看过详情的版本不再提示。markPrompted 会让 canShowPill 变为 false，
    // 所以自动收起计时不能与它共用一个 effect。
    LaunchedEffect(updateCode, canShowPill, updateState.sheetOpen) {
        val code = updateCode ?: return@LaunchedEffect
        if (canShowPill || updateState.sheetOpen) app.updater.markPrompted(code)
        if (canShowPill) pillVisible = true
        if (updateState.sheetOpen) pillVisible = false
    }
    LaunchedEffect(updateCode, pillVisible) {
        if (pillVisible) kotlinx.coroutines.delay(5_000L)
        pillVisible = false
    }

    CompositionLocalProvider(LocalHazeState provides hazeState, ai.ownward.app.ui.LocalLibraryBase provides client.absUrl("")) {
        Scaffold(
            containerColor = MaterialTheme.colorScheme.background,
            contentWindowInsets = WindowInsets(0, 0, 0, 0),
            bottomBar = {
                if (showBottomBar) NavigationBar(
                    containerColor = Color.Transparent,
                    modifier = Modifier.glassBar(),
                ) {
                    tabs.forEach { tab ->
                        NavigationBarItem(
                            selected = currentRoute == tab.route,
                            onClick = {
                                if (currentRoute != tab.route) nav.navigate(tab.route) {
                                    popUpTo(graphRoot) { saveState = true }
                                    launchSingleTop = true
                                    restoreState = true
                                }
                            },
                            icon = tab.icon,
                            label = { Text(tab.label) },
                            colors = NavigationBarItemDefaults.colors(
                                selectedIconColor = MaterialTheme.colorScheme.primary,
                                selectedTextColor = MaterialTheme.colorScheme.primary,
                                indicatorColor = MaterialTheme.colorScheme.surfaceVariant,
                            ),
                        )
                    }
                }
            },
        ) { padding ->
            CompositionLocalProvider(LocalBottomBarPadding provides padding.calculateBottomPadding()) {
                Column(Modifier.fillMaxSize()) {
                    ApprovalBar(
                        items = visibleApprovals,
                        canQuickApprove = approvalCenter::canQuickApprove,
                        onQuickApprove = { d ->
                            scope.launch {
                                approvalCenter.quickApprove(d)?.let { msg ->
                                    android.widget.Toast.makeText(context, msg, android.widget.Toast.LENGTH_SHORT).show()
                                }
                            }
                        },
                        onExpand = { showApprovalSheet = true },
                        modifier = Modifier.statusBarsPadding(),
                    )
                    Box(Modifier.weight(1f)) {
                        NavHost(
                            navController = nav,
                            startDestination = graphRoot,
                            modifier = Modifier.fillMaxSize(),
                        ) {
                            composable("assistant") {
                                ChatInboxScreen(
                                    state = chats,
                                    onConsult = { draft ->
                                        nav.navigate("draft?target=assistant&name=" + navEnc(chats.work.assistantName))
                                        nav.currentBackStackEntry?.savedStateHandle?.set("consult", draft)
                                    },
                                    pendingSessionIds = pendingSessionIds,
                                    onNew = { showNewSheet = true },
                                    onOpen = { navigateAppRoute(AppRoute.Item(it, "chat")) },
                                )
                            }
                            composable("work") {
                                val pendingReqAt = remember(approvalCenter.pending) {
                                    buildMap<String, Long> {
                                        for (d in approvalCenter.pending) {
                                            val ms = runCatching { java.time.Instant.parse(d.requestedAt).toEpochMilli() }.getOrNull() ?: continue
                                            for (k in if (d.workItemId == "") listOf(d.sessionId, d.taskId) else listOf(d.pendingKey)) {
                                                if (k.isNotEmpty()) {
                                                    val prev = this[k]
                                                    if (prev == null || ms < prev) this[k] = ms
                                                }
                                            }
                                        }
                                    }
                                }
                                WorkScreen(
                                    client = client,
                                    onOpenTask = { nav.navigate(taskRoute(it)) },
                                    onNewTask = { showNewSheet = true },
                                    onOpenChats = { query, archived ->
                                        chats.request = query to archived
                                        navigateAppRoute(AppRoute.Item("assistant", "chat"))
                                    },
                                    onOpenAssistant = { key -> nav.navigate(assistantRoute(key)) },
                                    pendingSessionIds = pendingSessionIds,
                                    pendingRequestedAt = pendingReqAt,
                                    onOpenThread = { id, n -> nav.navigate(taskRoute(id, thread = n)) },
                                )
                            }
                            composable("today") {
                                TodayScreen(
                                    client = client,
                                    approvalCenter = approvalCenter,
                                    onOpenTask = { navigateAppRoute(AppRoute.Item(it, "chat")) },
                                    onOpenSettings = { nav.navigate("settings") },
                                    initialDraftKey = pendingDraftKey,
                                    onDraftConsumed = { pendingDraftKey = null },
                                    bridgedActionIds = signoffActionIds(approvalCenter.items),
                                )
                            }
                            composable("more") {
                                MoreScreen(
                                    onOpenRoles = { nav.navigate("roles") },
                                    onOpenNotes = { nav.navigate("notes") },
                                    onOpenSources = { nav.navigate("sources") },
                                    onOpenSettings = { nav.navigate("settings") },
                                )
                            }
                            composable("notes") {
                                NotesScreen(
                                    client = client,
                                    onBack = { nav.popBackStack() },
                                    onOpenNote = { p -> nav.navigate("noteDetail?path=" + Uri.encode(p)) },
                                    onOpenRoute = navigateAppRoute,
                                )
                            }
                            composable(
                                "noteDetail?path={path}",
                                arguments = listOf(navArgument("path") { type = NavType.StringType; nullable = true; defaultValue = null }),
                            ) { entry ->
                                NoteDetailScreen(
                                    client = client,
                                    path = entry.arguments?.getString("path").orEmpty(),
                                    onBack = { nav.popBackStack() },
                                )
                            }
                            composable("sources") {
                                SourcesScreen(
                                    client = client,
                                    onBack = { nav.popBackStack() },
                                    onOpenObserve = { ccId, taskId ->
                                        val q = buildList {
                                            if (!ccId.isNullOrEmpty()) add("id=${Uri.encode(ccId)}")
                                            if (!taskId.isNullOrEmpty()) add("task=${Uri.encode(taskId)}")
                                        }.joinToString("&")
                                        nav.navigate("observe" + if (q.isEmpty()) "" else "?$q")
                                    },
                                    onOpenRoute = navigateAppRoute,
                                )
                            }
                            composable("roles") {
                                RolesScreen(
                                    client = client,
                                    onBack = { nav.popBackStack() },
                                    onDispatchRole = { nav.navigate("roleHub/${Uri.encode(it)}") },
                                )
                            }
                            composable("roleHub/{role}") { entry ->
                                RoleHubScreen(
                                    client = client,
                                    roleId = entry.arguments?.getString("role").orEmpty(),
                                    onBack = { nav.popBackStack() },
                                    onOpenTask = { nav.navigate(taskRoute(it)) },
                                    onOpenDispatchRole = { r -> nav.navigate("dispatchRole/${Uri.encode(r)}") },
                                )
                            }
                            composable("dispatchRole/{role}") { entry ->
                                DispatchScreen(
                                    client = client,
                                    onBack = { nav.popBackStack() },
                                    onDispatched = { id ->
                                        nav.navigate("task/$id") { popUpTo("dispatchRole/{role}") { inclusive = true } }
                                    },
                                    initialRole = entry.arguments?.getString("role"),
                                )
                            }
                            composable(
                                "observe?id={id}&task={task}",
                                arguments = listOf("id", "task").map { k ->
                                    navArgument(k) { type = NavType.StringType; nullable = true; defaultValue = null }
                                },
                            ) { entry ->
                                ObserveScreen(
                                    client = client,
                                    ccId = entry.arguments?.getString("id"),
                                    taskId = entry.arguments?.getString("task"),
                                    onBack = { nav.popBackStack() },
                                    onAdopted = { id ->
                                        nav.navigate("task/$id") { popUpTo("observe?id={id}&task={task}") { inclusive = true } }
                                    },
                                )
                            }
                            composable("dispatch") {
                                DispatchScreen(
                                    client = client,
                                    onBack = { nav.popBackStack() },
                                    onDispatched = { id ->
                                        nav.navigate("task/$id") { popUpTo("dispatch") { inclusive = true } }
                                    },
                                )
                            }
                            composable(
                                TASK_ROUTE,
                                arguments = listOf("thread", "view", "focus").map { k ->
                                    navArgument(k) { type = NavType.StringType; nullable = true; defaultValue = null }
                                },
                            ) { entry ->
                                androidx.compose.runtime.key(entry.arguments?.getString("id"), entry.arguments?.getString("view"), entry.arguments?.getString("focus")) {
                                    val curTaskId = entry.arguments?.getString("id") ?: ""
                                    TaskDetailScreen(
                                        client = client,
                                        taskId = curTaskId,
                                        onBack = { nav.popBackStack() },
                                        onOpenTask = { nextId ->
                                            if (nav.currentBackStackEntry == entry && nextId.isNotEmpty() && nextId != curTaskId) {
                                                nav.navigate(taskRoute(nextId))
                                            }
                                        },
                                        onOpenAssistant = { key -> nav.navigate(assistantRoute(key)) },
                                        threadIndex = entry.arguments?.getString("thread")?.toIntOrNull(),
                                        initialView = entry.arguments?.getString("view"),
                                        focusRequestId = entry.arguments?.getString("focus"),
                                        approvalCenter = approvalCenter,
                                    )
                                }
                            }
                            composable(
                                ASSISTANT_ROUTE,
                                arguments = listOf(navArgument("focus") { type = NavType.StringType }),
                            ) { entry ->
                                AssistantScreen(
                                    client = client,
                                    focusKey = entry.arguments?.getString("focus").orEmpty(),
                                    approvalCenter = approvalCenter,
                                    initialAction = remember(entry) { entry.savedStateHandle.remove<String>("justSent") },
                                    onNewChat = { name -> nav.navigate("draft?target=assistant&name=" + navEnc(name)) },
                                    onHandoff = { id ->
                                        if (nav.currentBackStackEntry == entry) nav.navigate(taskRoute(id)) {
                                            popUpTo(ASSISTANT_ROUTE) { inclusive = true }
                                        }
                                    },
                                    pendingSessionIds = pendingSessionIds,
                                    onBack = { nav.popBackStack() },
                                    onOpenTask = { nav.navigate(taskRoute(it)) },
                                    onSelfDispatch = { nav.navigate("dispatch") },
                                )
                            }
                            composable(
                                DRAFT_ROUTE,
                                arguments = listOf("target", "name", "sub").map { k ->
                                    navArgument(k) { type = NavType.StringType; nullable = true; defaultValue = null }
                                },
                            ) { entry ->
                                val target = entry.arguments?.getString("target") ?: "assistant"
                                DraftScreen(
                                    client = client,
                                    initialText = remember(entry) { entry.savedStateHandle.remove<String>("consult").orEmpty() },
                                    target = target,
                                    name = entry.arguments?.getString("name") ?: "Ownward",
                                    sub = entry.arguments?.getString("sub").orEmpty(),
                                    onBack = { nav.popBackStack() },
                                    onSent = { id ->
                                        if (nav.currentBackStackEntry == entry) {
                                            if (id == null) nav.popBackStack()
                                            else {
                                                val active = entry.lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED)
                                                nav.navigate(appRouteNav(AppRoute.Item(id, "chat"))) {
                                                    popUpTo(DRAFT_ROUTE) { inclusive = true }
                                                }
                                                if (active && id.startsWith("as:")) nav.currentBackStackEntry?.savedStateHandle
                                                    ?.set("justSent", id.removePrefix("as:"))
                                            }
                                        }
                                    },
                                )
                            }
                            composable("settings") {
                                SettingsScreen(
                                    app = app,
                                    config = config,
                                    registry = registry,
                                    onDeviceSwitched = onDeviceSwitchedFromSettings,
                                    onBack = { nav.popBackStack() },
                                )
                            }
                        }
                        androidx.compose.animation.AnimatedVisibility(
                            visible = pillVisible && showBottomBar && updateState.showMoreBadge &&
                                visibleApprovals.isEmpty() && !updateObscured,
                            enter = fadeIn() + slideInVertically { it / 2 },
                            exit = fadeOut() + slideOutVertically { it / 2 },
                            modifier = Modifier
                                .align(Alignment.BottomCenter)
                                .padding(bottom = padding.calculateBottomPadding() + 12.dp),
                        ) {
                            UpdateBottomPill(
                                state = updateState,
                                onAction = {
                                    pillVisible = false
                                    app.updater.openSheet()
                                },
                                onDismiss = { pillVisible = false },
                            )
                        }
                    }
                }
            }
            if (updateState.sheetOpen && updateState.hasUpdate) {
                UpdateBottomSheet(state = updateState, updater = app.updater, client = client)
            }
            if (showApprovalSheet) {
                ApprovalBottomSheet(
                    center = approvalCenter,
                    items = visibleApprovals,
                    onOpenTask = { d ->
                        when (val owner = d.workItemId) {
                            null -> Unit // 归属未知的旧请求保留在当前审批面板
                            "" -> {
                                showApprovalSheet = false
                                nav.navigate(taskRoute(d.taskId.ifEmpty { d.sessionId }, focus = d.requestId))
                            }
                            else -> {
                                showApprovalSheet = false
                                navigateAppRoute(AppRoute.Item(owner, "chat"))
                            }
                        }
                    },
                    onDismiss = { showApprovalSheet = false },
                )
            }
            if (showNewSheet) {
                NewPickerSheet(
                    client = client,
                    onPick = { c ->
                        showNewSheet = false
                        when {
                            c.key == "dir" -> nav.navigate("dispatch")
                            else -> nav.navigate("draft?target=" + navEnc(c.key) + "&name=" + navEnc(c.name) + "&sub=" + navEnc(c.sub))
                        }
                    },
                    onDismiss = { showNewSheet = false },
                )
            }
        }
    }
}

private fun notifyNewDecision(context: android.content.Context, text: String) {
    runCatching {
        val vib = if (android.os.Build.VERSION.SDK_INT >= 31)
            (context.getSystemService(android.content.Context.VIBRATOR_MANAGER_SERVICE) as android.os.VibratorManager).defaultVibrator
        else @Suppress("DEPRECATION") (context.getSystemService(android.content.Context.VIBRATOR_SERVICE) as android.os.Vibrator)
        if (android.os.Build.VERSION.SDK_INT >= 26) vib.vibrate(android.os.VibrationEffect.createOneShot(60, android.os.VibrationEffect.DEFAULT_AMPLITUDE))
        else @Suppress("DEPRECATION") vib.vibrate(60)
    }
    android.widget.Toast.makeText(context, text.ifEmpty { tr("有一条新的审批等你", "A new approval is waiting for you") }, android.widget.Toast.LENGTH_SHORT).show()
}
