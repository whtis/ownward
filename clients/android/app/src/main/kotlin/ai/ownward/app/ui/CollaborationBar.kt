package ai.ownward.app.ui

import ai.ownward.app.data.CollaborationNode
import ai.ownward.app.data.CollaborationView
import ai.ownward.app.ui.theme.ownwardColors
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp

/**
 * 事项详情顶部协作进展条（对齐 web/src/work/Collaboration.tsx）：
 * - 平时折叠仅占一行标题 + 横向可点芯片直达主事项/子任务；
 * - 存在需处理/异常项时自动展开完整协作树与失败回报原文。
 */
@Composable
fun CollaborationBar(
    view: CollaborationView,
    currentTaskId: String,
    onOpenTask: (String) -> Unit,
) {
    var expanded by remember(view.rootTaskId) { mutableStateOf(view.needsAttention > 0) }
    LaunchedEffect(view.needsAttention) {
        if (view.needsAttention > 0) expanded = true
    }

    val children = remember(view.nodes) { view.nodes.filter { it.depth > 0 } }
    val childAttention = remember(children) { children.count { it.state in COLLAB_ATTENTION_STATES } }
    val summary = remember(view) { collabSummaryText(view) }
    val quickNodes = remember(view, currentTaskId) { collabQuickNodes(view, currentTaskId) }
    val uriHandler = LocalUriHandler.current

    Surface(
        modifier = Modifier
            .fillMaxWidth()
            .padding(horizontal = 12.dp, vertical = 4.dp),
        shape = RoundedCornerShape(10.dp),
        color = ownwardColors.Surface2,
        border = BorderStroke(1.dp, ownwardColors.OutlineFaint),
    ) {
        Column(Modifier.fillMaxWidth()) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .clickable { expanded = !expanded }
                    .padding(horizontal = 12.dp, vertical = 8.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Text(
                    if (children.isNotEmpty()) tr("子任务 · ${children.size}", "Subtasks · ${children.size}")
                    else tr("协作进展", "Collaboration"),
                    style = MaterialTheme.typography.labelMedium,
                    fontWeight = FontWeight.SemiBold,
                    color = ownwardColors.Text,
                )
                if (summary.isNotEmpty()) {
                    Text(
                        summary,
                        style = MaterialTheme.typography.labelSmall,
                        color = if (childAttention > 0) ownwardColors.Warn else ownwardColors.TextDim,
                        fontWeight = if (childAttention > 0) FontWeight.Medium else FontWeight.Normal,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.weight(1f),
                    )
                } else {
                    Spacer(Modifier.weight(1f))
                }
                Text(
                    if (expanded) tr("收起详情", "Hide") else tr("查看详情", "Details"),
                    style = MaterialTheme.typography.labelSmall,
                    color = ownwardColors.Accent,
                    fontWeight = FontWeight.Medium,
                )
            }

            if (!expanded && quickNodes.isNotEmpty()) {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .horizontalScroll(rememberScrollState())
                        .padding(start = 12.dp, end = 12.dp, bottom = 9.dp),
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    quickNodes.forEach { node ->
                        CollaborationQuickChip(node = node, onClick = {
                            node.taskId?.let(onOpenTask)
                        })
                    }
                }
            }

            if (expanded) {
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .heightIn(max = 260.dp)
                        .verticalScroll(rememberScrollState())
                        .padding(start = 12.dp, end = 12.dp, bottom = 10.dp),
                    verticalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    Text(
                        tr(
                            "回报与执行结果在这里汇总；本轮结束不代表已验收或上线。",
                            "Reports and results are summarized here; turn completion does not mean accepted or shipped.",
                        ),
                        style = MaterialTheme.typography.labelSmall,
                        color = ownwardColors.TextDim,
                    )
                    view.nodes.forEach { node ->
                        CollaborationNodeRow(
                            node = node,
                            selected = node.taskId == currentTaskId,
                            onOpenTask = onOpenTask,
                            onOpenUrl = { url -> runCatching { uriHandler.openUri(url) } },
                        )
                    }
                    if (view.truncated) {
                        Text(
                            tr(
                                "协作记录较多，当前展示前 33 项；可打开子事项继续查看。",
                                "Many collaboration records; showing the first 33. Open a subtask to inspect more.",
                            ),
                            style = MaterialTheme.typography.labelSmall,
                            color = ownwardColors.Warn,
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun CollaborationQuickChip(
    node: CollaborationNode,
    onClick: () -> Unit,
) {
    val dotColor = collabDotColor(node.state)
    Row(
        modifier = Modifier
            .clip(RoundedCornerShape(7.dp))
            .background(ownwardColors.Surface1)
            .border(1.dp, ownwardColors.OutlineFaint, RoundedCornerShape(7.dp))
            .clickable(onClick = onClick)
            .padding(horizontal = 9.dp, vertical = 5.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(5.dp),
    ) {
        if (node.depth == 0) {
            Text("←", style = MaterialTheme.typography.labelSmall, color = ownwardColors.Accent)
            Text(
                tr("主事项", "Main"),
                style = MaterialTheme.typography.labelSmall,
                color = ownwardColors.TextDim,
                fontWeight = FontWeight.Medium,
            )
            Text(
                node.title.ifBlank { node.id },
                style = MaterialTheme.typography.labelSmall,
                color = ownwardColors.Text,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.widthIn(max = 180.dp),
            )
        } else {
            Box(Modifier.size(6.dp).background(dotColor, CircleShape))
            if (node.roleName.isNotBlank()) {
                Text(
                    node.roleName,
                    style = MaterialTheme.typography.labelSmall,
                    color = ownwardColors.TextDim,
                    fontWeight = FontWeight.Medium,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.widthIn(max = 96.dp),
                )
            }
            Text(
                node.title.ifBlank { node.id },
                style = MaterialTheme.typography.labelSmall,
                color = ownwardColors.Text,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.widthIn(max = 150.dp),
            )
            Text(
                collabStateLabel(node.state),
                style = MaterialTheme.typography.labelSmall,
                color = collabStateTextColor(node.state),
                maxLines = 1,
            )
            Text("→", style = MaterialTheme.typography.labelSmall, color = ownwardColors.Accent)
        }
    }
}

@Composable
private fun CollaborationNodeRow(
    node: CollaborationNode,
    selected: Boolean,
    onOpenTask: (String) -> Unit,
    onOpenUrl: (String) -> Unit,
) {
    val autoExpandReport = node.state in setOf("failed", "unknown", "missing")
    var reportOpen by remember(node.id, autoExpandReport) { mutableStateOf(autoExpandReport) }
    val indent = (node.depth.coerceIn(0, 3) * 12).dp

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .padding(start = indent),
        verticalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        HorizontalDivider(color = ownwardColors.OutlineFaint)
        Row(
            modifier = Modifier.fillMaxWidth().padding(top = 4.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            Text(
                collabStateLabel(node.state),
                style = MaterialTheme.typography.labelSmall,
                color = collabStateTextColor(node.state),
                fontWeight = if (node.state in COLLAB_ATTENTION_STATES) FontWeight.SemiBold else FontWeight.Normal,
            )
            Text(
                node.roleName,
                style = MaterialTheme.typography.labelMedium,
                fontWeight = FontWeight.SemiBold,
                color = ownwardColors.Text,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f, fill = false),
            )
            Text(
                if (node.depth > 0) collabPurposeLabel(node.purpose) else tr("主事项", "Main"),
                style = MaterialTheme.typography.labelSmall,
                color = ownwardColors.TextDim,
            )
        }
        val linkTaskId = node.taskId?.takeIf { it.isNotEmpty() && !selected }
        if (linkTaskId != null) {
            Text(
                "${node.title.ifBlank { linkTaskId }} →",
                style = MaterialTheme.typography.bodySmall,
                color = ownwardColors.Accent,
                modifier = Modifier.clickable { onOpenTask(linkTaskId) },
            )
        } else {
            Text(
                node.title.ifBlank { node.id },
                style = MaterialTheme.typography.bodySmall,
                color = ownwardColors.Text,
                fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Normal,
            )
        }
        if (node.summary.isNotBlank()) {
            Text(
                if (reportOpen) tr("收起回报", "Hide report") else tr("查看回报", "View report"),
                style = MaterialTheme.typography.labelSmall,
                color = ownwardColors.TextDim,
                modifier = Modifier.clickable { reportOpen = !reportOpen },
            )
            if (reportOpen) {
                SelectionContainer {
                    Text(
                        node.summary,
                        style = MaterialTheme.typography.bodySmall,
                        color = ownwardColors.TextDim,
                        modifier = Modifier
                            .fillMaxWidth()
                            .clip(RoundedCornerShape(6.dp))
                            .background(ownwardColors.Surface1)
                            .padding(8.dp),
                    )
                }
            }
        }
        if (isSafeGithubPrUrl(node.prUrl)) {
            Text(
                tr("查看 PR ↗", "View PR ↗"),
                style = MaterialTheme.typography.labelSmall,
                color = ownwardColors.Accent,
                modifier = Modifier.clickable { onOpenUrl(node.prUrl) },
            )
        }
    }
}

@Composable
private fun collabDotColor(state: String): Color = when (state) {
    "running" -> ownwardColors.Accent
    "reported" -> ownwardColors.Success
    "waiting" -> ownwardColors.Warn
    "failed", "unknown", "missing" -> ownwardColors.Danger
    else -> ownwardColors.TextDim
}

@Composable
private fun collabStateTextColor(state: String): Color = when (state) {
    "waiting" -> ownwardColors.Warn
    "failed", "unknown", "missing" -> ownwardColors.Danger
    else -> ownwardColors.TextDim
}
