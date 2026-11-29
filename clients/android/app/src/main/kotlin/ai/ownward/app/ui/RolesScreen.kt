package ai.ownward.app.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material3.Button
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBar
import androidx.compose.material3.TopAppBarDefaults
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import ai.ownward.app.data.AgentRole
import ai.ownward.app.data.OwnwardClient
import ai.ownward.app.data.RoleSuggestion
import ai.ownward.app.ui.theme.ownwardColors
import kotlinx.coroutines.launch

/**
 * 角色（web 角色页的手机版，只做「找到角色 → 派任务给它」这一件事）。
 * 项目 Owner 是往仓库派任务时自动建的，跨项目角色由人点头才建（顶上的建议），领域角色管没有仓库的那类活；
 * 原则 / 决策 / 候选晋升这些长期记忆的维护还在 web 角色页——手机上不做人工审批门。
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun RolesScreen(client: OwnwardClient, onBack: () -> Unit, onDispatchRole: (String) -> Unit) {
    var roles by remember { mutableStateOf<List<AgentRole>>(emptyList()) }
    var suggestions by remember { mutableStateOf<List<RoleSuggestion>>(emptyList()) }
    var loaded by remember { mutableStateOf(false) }
    var busyKey by remember { mutableStateOf<String?>(null) }
    var error by remember { mutableStateOf<String?>(null) }
    val scope = rememberCoroutineScope()

    suspend fun load() {
        try {
            val r = client.roles()
            roles = r.roles
            suggestions = if (r.dispatchRole) runCatching { client.roleSuggestions().suggestions }.getOrDefault(emptyList()) else emptyList()
            error = null
        } catch (e: Exception) {
            error = e.message
        }
        loaded = true
    }
    LaunchedEffect(Unit) { load() }

    fun accept(s: RoleSuggestion) {
        if (busyKey != null) return
        busyKey = s.key
        scope.launch {
            try {
                val r = client.createCrossRole(s.dirs)
                if (!r.ok) error = r.msg.ifBlank { tr("没建成", "Not created") } else load()
            } catch (e: Exception) {
                error = e.message
            } finally {
                busyKey = null
            }
        }
    }

    fun dismiss(s: RoleSuggestion) {
        if (busyKey != null) return
        busyKey = s.key
        scope.launch {
            try {
                val r = client.dismissRoleSuggestion(s.key)
                if (!r.ok) error = r.msg.ifBlank { tr("忽略失败", "Couldn't dismiss") } else suggestions = suggestions.filterNot { it.key == s.key }
            } catch (e: Exception) {
                error = e.message
            } finally {
                busyKey = null
            }
        }
    }

    Scaffold(
        containerColor = MaterialTheme.colorScheme.background,
        topBar = {
            Column(Modifier.glassBar()) {
                TopAppBar(
                    title = { Text(tr("角色", "Roles"), fontWeight = FontWeight.Bold) },
                    navigationIcon = { IconButton(onClick = onBack) { Icon(Icons.AutoMirrored.Filled.ArrowBack, tr("返回", "Back")) } },
                    colors = TopAppBarDefaults.topAppBarColors(containerColor = Color.Transparent),
                )
                ErrorBanner(error)
            }
        },
    ) { padding ->
        val groups = groupRoles(roles)
        LazyColumn(
            Modifier.fillMaxSize().hazeContent(),
            contentPadding = PaddingValues(top = padding.calculateTopPadding() + 4.dp, bottom = padding.calculateBottomPadding() + 24.dp),
        ) {
            if (suggestions.isNotEmpty()) {
                item { SectionHeader(tr("发现跨项目的工作", "Cross-project work found")) }
                items(suggestions, key = { "sg-" + it.key }) { s ->
                    Surface(
                        shape = MaterialTheme.shapes.medium,
                        color = MaterialTheme.colorScheme.primary.copy(alpha = 0.10f),
                        modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 4.dp),
                    ) {
                        Column(Modifier.padding(12.dp)) {
                            Text(s.labels.joinToString(" + "), style = MaterialTheme.typography.bodyMedium, fontWeight = FontWeight.SemiBold)
                            Text(suggestionSub(s), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                            Row(Modifier.padding(top = 8.dp), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                Button(onClick = { accept(s) }, enabled = busyKey == null) { Text(tr("建「${s.name}」", "Create “${s.name}”")) }
                                TextButton(onClick = { dismiss(s) }, enabled = busyKey == null) { Text(tr("忽略", "Dismiss")) }
                            }
                        }
                    }
                }
            }
            roleSection(tr("项目 Owner", "Project owner"), groups.owners, onDispatchRole)
            roleSection(tr("领域角色", "Domain roles"), groups.domains, onDispatchRole)
            roleSection(tr("跨项目角色", "Cross-project roles"), groups.cross, onDispatchRole)
            roleSection(tr("人建的角色", "Roles you created"), groups.manual, onDispatchRole)
            if (loaded && roles.isEmpty() && error == null) item {
                Hint(tr("还没有角色。往一个 git 仓库派任务，就会自动生成它的项目 Owner", "No roles yet. Dispatch a task to a git repository and its project owner is created automatically."))
            }
            if (roles.isNotEmpty()) item {
                Hint(tr("点角色查看进行中会话、历史记录与长期记忆，也可直接续聊或新派", "Tap a role to view active sessions, history & memory, or continue/dispatch directly"))
            }
        }
    }
}

private fun androidx.compose.foundation.lazy.LazyListScope.roleSection(
    title: String, list: List<AgentRole>, onDispatchRole: (String) -> Unit,
) {
    if (list.isEmpty()) return
    item(key = "h-$title") { SectionHeader(title) }
    items(list, key = { "r-" + it.id }) { r ->
        // 冲突的角色服务端一概拒绝操作：照样列出来（藏掉等于让那份记忆凭空消失），但点不进去
        EntityRow(
            title = r.name.ifBlank { r.id },
            sub = if (r.conflict) "⚠️ " + r.conflictMsg.ifBlank { tr("这个角色有歧义，先在网页角色页处理", "This role is ambiguous; resolve it on the web Roles page first") } else roleSub(r),
            dot = if (r.conflict) ownwardColors.Danger else null,
        ) { if (!r.conflict) onDispatchRole(r.id) }
    }
}

@Composable
private fun Hint(text: String) {
    Text(
        text,
        style = MaterialTheme.typography.bodySmall,
        color = MaterialTheme.colorScheme.onSurfaceVariant,
        modifier = Modifier.padding(horizontal = 24.dp, vertical = 12.dp),
    )
}
