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
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.KeyboardArrowRight
import androidx.compose.material.icons.outlined.Description
import androidx.compose.material.icons.outlined.Groups
import androidx.compose.material.icons.outlined.RssFeed
import androidx.compose.material.icons.outlined.Settings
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
            item(key = "roles") {
                MoreEntryRow(
                    icon = Icons.Outlined.Groups,
                    title = tr("角色与记忆", "Roles & Memory"),
                    sub = tr("查看进行中会话、历史记录与长期记忆", "Active sessions, history & role memory"),
                    onClick = onOpenRoles,
                )
            }
            item(key = "notes") {
                MoreEntryRow(
                    icon = Icons.Outlined.Description,
                    title = tr("资料库", "Library"),
                    sub = tr("浏览 Vault 笔记与管理 HTML 分享", "Browse Vault notes & manage HTML shares"),
                    onClick = onOpenNotes,
                )
            }
            item(key = "sources") {
                MoreEntryRow(
                    icon = Icons.Outlined.RssFeed,
                    title = tr("来源", "Sources"),
                    sub = tr("通知流、飞书消息与本机外部会话", "Feed, Lark & external CLI sessions"),
                    onClick = onOpenSources,
                )
            }
            item(key = "sys-div") { HorizontalDivider(Modifier.padding(vertical = 8.dp)) }
            item(key = "settings") {
                MoreEntryRow(
                    icon = Icons.Outlined.Settings,
                    title = tr("系统设置", "Settings"),
                    sub = tr("服务器连接、语言与版本检查", "Server connection, language & updates"),
                    dot = updateDot,
                    onClick = onOpenSettings,
                )
            }
        }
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
        Icon(icon, null, tint = MaterialTheme.colorScheme.primary, modifier = Modifier.size(22.dp))
        Spacer(Modifier.width(14.dp))
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                Text(title, style = MaterialTheme.typography.bodyLarge, fontWeight = FontWeight.Medium)
                if (dot) Box(Modifier.size(7.dp).background(ownwardColors.Accent, CircleShape))
            }
            Text(sub, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 1)
        }
        Icon(Icons.AutoMirrored.Filled.KeyboardArrowRight, null, tint = MaterialTheme.colorScheme.onSurfaceVariant)
    }
}
