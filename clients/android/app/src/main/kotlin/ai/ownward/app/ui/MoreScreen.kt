package ai.ownward.app.ui

import ai.ownward.app.App
import ai.ownward.app.ui.theme.ownwardColors
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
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
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.outlined.Computer
import androidx.compose.material3.Surface
import ai.ownward.app.data.ServerRegistrySnapshot
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.KeyboardArrowRight
import androidx.compose.material.icons.outlined.Description
import androidx.compose.material.icons.outlined.Groups
import androidx.compose.material.icons.outlined.RssFeed
import androidx.compose.material.icons.outlined.Settings
import androidx.compose.material.icons.outlined.Web
import androidx.compose.runtime.rememberCoroutineScope
import kotlinx.coroutines.launch
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.material3.TopAppBar
import androidx.compose.material3.TopAppBarDefaults
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun MoreScreen(
    onOpenRoles: () -> Unit,
    onOpenNotes: () -> Unit,
    onOpenSources: () -> Unit,
    onOpenSettings: () -> Unit,
) {
    val app = LocalContext.current.applicationContext as App
    val updateState by app.updater.state.collectAsState()
    val updateDot = updateState.showMoreBadge
    val registry by app.settings.registry.collectAsState(initial = ServerRegistrySnapshot())
    val scope = rememberCoroutineScope()

    Scaffold(
        containerColor = MaterialTheme.colorScheme.background,
        contentWindowInsets = WindowInsets.statusBars,
        topBar = {
            TopAppBar(
                title = { Text(tr("更多", "More"), fontWeight = FontWeight.Bold) },
                modifier = Modifier.glassBar(),
                colors = TopAppBarDefaults.topAppBarColors(containerColor = Color.Transparent),
            )
        },
    ) { padding ->
        LazyColumn(
            Modifier.fillMaxSize().hazeContent(),
            contentPadding = PaddingValues(
                top = padding.calculateTopPadding() + 8.dp,
                bottom = LocalBottomBarPadding.current + 24.dp,
            ),
        ) {
            if (updateDot) {
                item(key = "update-card") {
                    UpdateMoreCard(
                        state = updateState,
                        onOpen = { app.updater.openSheet() },
                        onDismiss = { app.updater.dismissCurrent() },
                    )
                }
            }
            item(key = "unified-next-card") {
                MoreGroup {
                    MoreEntryRow(
                        icon = Icons.Outlined.Web,
                        title = tr("体验新版统一工作台（/next）", "Try Unified Next Workbench (/next)"),
                        sub = tr(
                            "直连主机标准 React 五端统一界面，顶部可随时一键切回旧原生版",
                            "Live React unified UI from your host; switch back to native UI anytime",
                        ),
                        dot = true,
                        onClick = {
                            scope.launch { app.settings.setUseUnifiedNextWorkbench(true) }
                        },
                    )
                }
            }
            item(key = "workspace") {
                MoreGroup {
                    MoreEntryRow(Icons.Outlined.Groups, tr("角色与记忆", "Roles & Memory"),
                        tr("按角色查找历史会话和长期记忆", "Browse chats and memory by role"), onClick = onOpenRoles)
                    HorizontalDivider(Modifier.padding(start = 64.dp), color = ownwardColors.OutlineFaint)
                    MoreEntryRow(Icons.Outlined.Description, tr("资料库", "Library"),
                        tr("笔记、分享和文件传输", "Notes, shares and file transfers"), onClick = onOpenNotes)
                    HorizontalDivider(Modifier.padding(start = 64.dp), color = ownwardColors.OutlineFaint)
                    MoreEntryRow(Icons.Outlined.RssFeed, tr("来源", "Sources"),
                        tr("通知、飞书消息和外部会话", "Notifications, Lark and external sessions"), onClick = onOpenSources)
                }
            }
            item(key = "settings") {
                registry.activeProfile?.displayName?.takeIf { it.isNotBlank() }?.let { name ->
                    Row(Modifier.padding(start = 24.dp, top = 22.dp, bottom = 4.dp, end = 24.dp),
                        verticalAlignment = Alignment.CenterVertically) {
                        Icon(Icons.Outlined.Computer, null, Modifier.size(16.dp), tint = ownwardColors.TextSecondary)
                        Spacer(Modifier.width(8.dp))
                        Text(tr("当前设备 · $name", "Current device · $name"),
                            style = MaterialTheme.typography.bodySmall, color = ownwardColors.TextSecondary)
                    }
                }
                MoreGroup {
                    MoreEntryRow(Icons.Outlined.Settings, tr("系统设置", "Settings"),
                        tr("切换设备、语言和检查更新", "Devices, language and updates"), dot = updateDot, onClick = onOpenSettings)
                }
            }
        }
    }
}

@Composable
private fun MoreGroup(content: @Composable () -> Unit) {
    Surface(
        modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 6.dp),
        shape = RoundedCornerShape(18.dp),
        color = ownwardColors.Surface1,
    ) {
        Column { content() }
    }
}

@Composable
private fun MoreEntryRow(
    icon: ImageVector,
    title: String,
    sub: String,
    dot: Boolean = false,
    onClick: () -> Unit,
) {
    Row(
        Modifier.fillMaxWidth().clickable(onClick = onClick).padding(horizontal = 16.dp, vertical = 14.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Box(
            Modifier.size(36.dp).background(ownwardColors.Bg, RoundedCornerShape(12.dp)),
            contentAlignment = Alignment.Center,
        ) { Icon(icon, null, tint = ownwardColors.TextSecondary, modifier = Modifier.size(20.dp)) }
        Spacer(Modifier.width(14.dp))
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(4.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                Text(title, style = MaterialTheme.typography.bodyLarge, fontWeight = FontWeight.SemiBold)
                if (dot) Box(Modifier.size(7.dp).background(ownwardColors.Accent, CircleShape))
            }
            Text(sub, style = MaterialTheme.typography.bodySmall, color = ownwardColors.TextSecondary)
        }
        Icon(Icons.AutoMirrored.Filled.KeyboardArrowRight, null, tint = MaterialTheme.colorScheme.onSurfaceVariant)
    }
}
