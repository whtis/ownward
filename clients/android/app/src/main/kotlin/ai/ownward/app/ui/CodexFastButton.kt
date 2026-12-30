package ai.ownward.app.ui

import ai.ownward.app.data.CodexFastState
import ai.ownward.app.data.OwnwardClient
import ai.ownward.app.ui.theme.ownwardColors
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Bolt
import androidx.compose.material.icons.filled.Check
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.repeatOnLifecycle
import kotlinx.coroutines.delay

@Composable
internal fun rememberCodexFast(client: OwnwardClient): CodexFastState {
    val state by client.codexFast.state.collectAsState()
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    LaunchedEffect(client, lifecycle) {
        lifecycle.repeatOnLifecycle(Lifecycle.State.RESUMED) {
            while (true) { client.codexFast.refresh(); delay(60_000) }
        }
    }
    return state
}

@Composable
internal fun CodexFastButton(client: OwnwardClient, state: CodexFastState, model: String,
    enabled: Boolean = true, onMessage: suspend (String) -> Unit) {
    LaunchedEffect(client, state.error) {
        state.error?.let { message ->
            onMessage(message)
            client.codexFast.dismissError(message)
        }
    }
    val canToggle = enabled && state.canToggle(model)
    val label = tr("新会话默认 Fast", "Default Fast for new sessions")
    val status = when {
        state.saving -> tr("正在保存", "Saving")
        !state.loaded -> tr("正在读取", "Loading")
        state.effective == null -> tr("状态未知", "Unknown")
        state.on -> tr("已开启", "On")
        else -> tr("已关闭", "Off")
    }
    val hint = if (!state.on && state.loaded && !state.canToggle(model) && !state.saving)
        tr("模型未确认支持 Fast", "Fast support is not confirmed for this model")
    else tr("仅新会话和分叉；已有线程保留原档位。Fast 可能增加用量。", "New sessions and forks only; existing threads keep their tier. Fast may increase usage.")
    val color = if (state.on) ownwardColors.Accent else ownwardColors.TextDim
    Row(Modifier.heightIn(min = 48.dp).clip(RoundedCornerShape(10.dp))
        .background(if (state.on) ownwardColors.Accent.copy(alpha = 0.12f) else ownwardColors.Surface2)
        .toggleable(state.on, enabled = canToggle, role = Role.Switch, onValueChange = {
            client.codexFast.startToggle(model)
        })
        .semantics { contentDescription = "$label. $hint"; stateDescription = status }
        .padding(horizontal = 8.dp, vertical = 4.dp), verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(4.dp)) {
        Icon(Icons.Filled.Bolt, null, Modifier.size(14.dp), tint = color)
        Column {
            Text(tr("默认 Fast", "Default Fast"), style = MaterialTheme.typography.labelSmall, color = color)
            Text(tr("新会话 · 分叉", "New · Fork"), style = MaterialTheme.typography.labelSmall, color = color)
        }
        if (state.on) Icon(Icons.Filled.Check, null, Modifier.size(14.dp), tint = color)
        else if (state.saving || state.effective == null) Text(if (state.saving) "…" else "?", color = color)
    }
}
