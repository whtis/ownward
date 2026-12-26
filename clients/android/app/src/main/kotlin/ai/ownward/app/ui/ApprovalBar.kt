package ai.ownward.app.ui

import androidx.compose.foundation.layout.heightIn
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.semantics
import ai.ownward.app.data.Decision
import ai.ownward.app.ui.theme.ownwardColors
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.ChevronRight
import androidx.compose.material.icons.automirrored.filled.OpenInNew
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.launch

/**
 * 全局胶囊条：第一条等你的审批 + 总数。「批准」只给 quickApprovable 的（策略判 ask、非高危、非提问）；
 * 其余点条子打开审批 sheet，看「为什么问你」再答。
 */
@Composable
fun ApprovalBar(
    items: List<Decision>,
    canQuickApprove: (Decision) -> Boolean,
    onQuickApprove: (Decision) -> Unit,
    onExpand: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val first = items.firstOrNull() ?: return
    // 读屏：整条是一个按钮（「打开审批」），状态念「N 个等你」；「批准」是条里单独的一个按钮
    val waiting = tr("${items.size} 个等你", "${items.size} waiting")
    Surface(
        shape = CircleShape,
        color = MaterialTheme.colorScheme.surfaceVariant,
        shadowElevation = 2.dp,
        modifier = modifier
            .fillMaxWidth()
            .padding(horizontal = 12.dp, vertical = 4.dp)
            .clickable(role = Role.Button, onClickLabel = tr("打开审批", "Open approvals"), onClick = onExpand)
            .semantics { stateDescription = waiting; liveRegion = LiveRegionMode.Polite },
    ) {
        Row(
            Modifier.fillMaxWidth().heightIn(min = 48.dp).padding(start = 14.dp, end = 8.dp, top = 2.dp, bottom = 2.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            StatusDot(ownwardColors.Warn)
            Spacer(Modifier.width(10.dp))
            Column(Modifier.weight(1f)) {
                Text(
                    capsuleHeadline(items.size, first.kind),
                    style = MaterialTheme.typography.labelSmall,
                    color = ownwardColors.Warn,
                    fontWeight = FontWeight.Bold,
                )
                Text(
                    pendingSentence(first),
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurface,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
            if (canQuickApprove(first)) {
                Spacer(Modifier.width(8.dp))
                // 不写死 28dp 高：Button 自带 48dp 触控下限，写死会把可点区域压小（TouchTargetSizeCheck）
                Button(
                    onClick = { onQuickApprove(first) },
                    colors = ButtonDefaults.buttonColors(containerColor = ownwardColors.Success),
                    contentPadding = PaddingValues(horizontal = 12.dp, vertical = 4.dp),
                    modifier = Modifier.semantics { contentDescription = tr("批准：", "Approve: ") + pendingSentence(first) },
                ) {
                    Text(tr("批准", "Approve"), style = MaterialTheme.typography.labelSmall)
                }
            }
            Spacer(Modifier.width(4.dp))
            Icon(
                Icons.Filled.ChevronRight,
                contentDescription = null,   // 整条的 onClickLabel 已经说了「打开审批」
                tint = MaterialTheme.colorScheme.onSurfaceVariant,
                modifier = Modifier.size(16.dp),
            )
        }
    }
}

/** 审批 sheet：每条一张 M1 的 DecisionCard（「为什么问你」、记住…、提问选项都在卡上），标题点进那个任务的对话 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun ApprovalBottomSheet(
    center: ApprovalCenter,
    items: List<Decision>,
    onOpenTask: (Decision) -> Unit,
    onDismiss: () -> Unit,
) {
    val scope = rememberCoroutineScope()
    ModalBottomSheet(onDismissRequest = onDismiss) {
        Column(Modifier.fillMaxWidth().padding(bottom = 32.dp)) {
            Text(
                tr("等你处理", "Waiting for you"),
                style = MaterialTheme.typography.titleMedium,
                fontWeight = FontWeight.Bold,
                modifier = Modifier.padding(horizontal = 16.dp, vertical = 8.dp),
            )
            if (items.isEmpty()) Text(
                tr("都处理完了", "All caught up"),
                style = MaterialTheme.typography.bodyMedium,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                modifier = Modifier.padding(16.dp),
            )
            LazyColumn(Modifier.fillMaxWidth()) {
                items(items.size, key = { i -> items[i].id }) { i ->
                    val d = items[i]
                    val owner = d.workItemId
                    val canOpen = owner != null && !owner.startsWith("room:")
                    Column {
                        Row(
                            Modifier.fillMaxWidth().heightIn(min = 48.dp)
                                .clickable(enabled = canOpen, onClickLabel = tr("打开这件事", "Open this item")) { onOpenTask(d) }
                                .padding(horizontal = 16.dp, vertical = 6.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Text(
                                when {
                                    owner == null -> tr("无法定位原会话，请在这里核对请求", "Original chat unknown. Review here.")
                                    owner.startsWith("as:") -> tr("主助手会话", "Assistant chat")
                                    owner.startsWith("room:") -> tr("协作室", "Room")
                                    else -> owner.ifBlank { d.taskId.ifEmpty { d.sessionId } }
                                },
                                style = MaterialTheme.typography.labelSmall,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                            )
                            Spacer(Modifier.width(4.dp))
                            if (canOpen) Icon(Icons.AutoMirrored.Filled.OpenInNew, null, modifier = Modifier.size(12.dp), tint = MaterialTheme.colorScheme.onSurfaceVariant)
                        }
                        DecisionCard(perm = center.permOf(d), phase = center.phases[d.id] ?: CardPhase.Idle) { choice, answer, remember ->
                            scope.launch { center.submit(d, choice, answer, remember) }
                        }
                    }
                }
            }
        }
    }
}
