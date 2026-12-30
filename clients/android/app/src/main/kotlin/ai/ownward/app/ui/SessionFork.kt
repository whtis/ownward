package ai.ownward.app.ui

import ai.ownward.app.data.AgentState
import ai.ownward.app.data.ApiException
import ai.ownward.app.data.HostInfoKind
import ai.ownward.app.data.OwnwardClient
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Checkbox
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch

// 分叉只读原会话，不受接力所需的空闲、输入权、审批或队列限制。旧服务端只拦能确定的情况。
internal fun forkBlockReason(state: AgentState?, kind: String?): String? {
    if (state == null) return tr("会话加载中", "Loading session")
    val reason = state.forkUnavailableReason?.takeIf { it.isNotBlank() } ?: when {
        kind == "role-main" || kind == "org-main" -> "main"
        state.operability == "read-only" -> "read_only"
        (state.providerId?.ifBlank { null } ?: state.backend) !in setOf("codex", "claude", "pi") -> "unsupported"
        state.lineage.any { it.current && it.nativeRef.isNullOrBlank() } -> "no_history"
        else -> return null
    }
    return when (reason) {
        "main" -> tr("主会话无法分叉", "Main sessions cannot be forked")
        "not_engine" -> tr("仅后台引擎会话可分叉", "Only background engine sessions can be forked")
        "read_only" -> tr("只读会话无法分叉", "Read-only sessions cannot be forked")
        "resetting" -> tr("会话正在切换", "Session is switching")
        "no_history" -> tr("请先完成一轮对话", "Complete a turn first")
        "unsupported" -> tr("此引擎不支持分叉", "This engine does not support forking")
        "disabled" -> tr("尚未启用 Codex 分叉", "Codex forking is disabled")
        else -> tr("暂时无法分叉", "Forking is unavailable")
    }
}

@Composable
internal fun ForkDialog(
    client: OwnwardClient,
    taskId: String,
    blocked: String?,
    state: AgentState? = null,
    onDismiss: () -> Unit,
    onOpenTask: (String) -> Unit,
) {
    val scope = rememberCoroutineScope()
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    val inheritableTier = state?.inheritableCodexTier
    val rawProvider = state?.providerId?.ifBlank { null } ?: state?.backend
    val forkGuideProvider = rawProvider?.takeIf { it in HostInfoKind.FORK_GUIDE.allowedProviders }
    val showForkGuide = state?.forkGuidePage == "v1" && client.allowsDraftModelPage
    var inheritParentTier by remember(taskId, inheritableTier) { mutableStateOf(false) }
    var busy by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    var created by remember { mutableStateOf<String?>(null) }
    var autoOpen by remember { mutableStateOf(false) }
    DisposableEffect(lifecycle) {
        val observer = LifecycleEventObserver { _, event ->
            if (event == Lifecycle.Event.ON_PAUSE) autoOpen = false
        }
        lifecycle.addObserver(observer)
        onDispose { lifecycle.removeObserver(observer) }
    }

    fun open(id: String) {
        onDismiss()
        onOpenTask(id)
    }
    fun submit() {
        if (busy || blocked != null || !lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED)) return
        busy = true
        autoOpen = true
        error = null
        val selectedTier = if (inheritParentTier) inheritableTier else null
        scope.launch {
            try {
                val id = client.devFork(taskId, selectedTier)
                created = id
                if (autoOpen && lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED)) open(id)
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                error = (e as? ApiException)?.message
                    ?: tr("未确认结果，请先检查会话列表，避免重复分叉", "Result unknown. Check the chat list before retrying.")
            } finally {
                busy = false
            }
        }
    }
    AlertDialog(
        onDismissRequest = { if (!busy) onDismiss() },
        title = { Text(if (created != null) tr("已分叉", "Session forked") else tr("分叉会话？", "Fork session?")) },
        text = {
            Column {
                Text(tr(
                    "新会话保留上下文，与原会话共用工作目录。两边的文件改动会彼此影响。草稿留在这里，分叉后不会自动发送消息。",
                    "The new chat keeps the context and shares the working directory. File changes affect both chats. Your draft stays here. No message will be sent.",
                ))
                if (created == null && inheritableTier != null) {
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(top = 10.dp)
                            .clickable(enabled = !busy) { inheritParentTier = !inheritParentTier },
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Checkbox(
                            checked = inheritParentTier,
                            onCheckedChange = { inheritParentTier = it },
                            enabled = !busy,
                        )
                        Column(Modifier.padding(start = 4.dp)) {
                            Text(
                                if (inheritableTier == "priority") tr("本次分叉沿用 Fast 档位", "Keep Fast tier for this fork")
                                else tr("本次分叉沿用标准档位", "Keep Standard tier for this fork"),
                                style = MaterialTheme.typography.bodyMedium,
                            )
                            Text(
                                if (inheritParentTier && inheritableTier == "priority") tr("Fast 可能增加用量", "Fast may use more quota")
                                else tr("未勾选时跟随新会话首轮的默认设置", "Unchecked follows default tier on first turn"),
                                style = MaterialTheme.typography.bodySmall,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                            )
                        }
                    }
                }
                if (created == null && showForkGuide) {
                    HostInfoDialogButton(
                        client = client,
                        kind = HostInfoKind.FORK_GUIDE,
                        provider = forkGuideProvider,
                        tier = inheritableTier,
                        buttonLabel = tr("分叉说明", "Fork guide"),
                        dialogTitle = tr("会话分叉说明", "Session Fork Guide"),
                    )
                }
                if (created == null) (error ?: blocked)?.let {
                    Text(it, modifier = Modifier.padding(top = 12.dp), color = MaterialTheme.colorScheme.error)
                }
            }
        },
        confirmButton = {
            TextButton(
                enabled = !busy && (created != null || blocked == null),
                onClick = { created?.let { open(it) } ?: submit() },
            ) {
                Text(when {
                    busy -> tr("分叉中…", "Forking…")
                    created != null -> tr("打开新会话", "Open new chat")
                    else -> tr("分叉", "Fork")
                })
            }
        },
        dismissButton = {
            TextButton(enabled = !busy, onClick = onDismiss) {
                Text(if (created != null) tr("关闭", "Close") else tr("取消", "Cancel"))
            }
        },
    )
}
