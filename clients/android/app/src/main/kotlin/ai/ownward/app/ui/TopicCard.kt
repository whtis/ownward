package ai.ownward.app.ui

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import ai.ownward.app.data.TopicView
import ai.ownward.app.data.WorkItem
import ai.ownward.app.ui.theme.ownwardColors

@Composable
fun TopicCard(
    topic: TopicView,
    work: List<WorkItem>,
    onOpenTask: (String) -> Unit,
) {
    fun findCard(id: String): WorkItem? = work.firstOrNull { it.id == id || it.links.sessionId == id }
    val masterCard = findCard(topic.masterTaskId)
    val needsYou = topic.status == "blocked"
        || masterCard?.column == "needs-you"
        || topic.workerTaskIds.any { findCard(it)?.column == "needs-you" }
    val running = topic.status == "open" || topic.status == "verifying"
        || masterCard?.column == "running"
        || topic.workerTaskIds.any { findCard(it)?.column == "running" }

    var manualOpen by remember(topic.id) { mutableStateOf<Boolean?>(null) }
    val isOpen = manualOpen ?: needsYou
    val dotColor = when {
        needsYou -> ownwardColors.Warn
        running -> MaterialTheme.colorScheme.primary
        else -> MaterialTheme.colorScheme.onSurfaceVariant
    }

    val masterName = masterCard?.who?.roleName?.takeIf { it.isNotEmpty() } ?: tr("操盘角色", "Lead role")
    val workerDigest = if (topic.workerTaskIds.isEmpty()) {
        when (topic.status) {
            "verifying" -> tr("$masterName 核验中", "$masterName verifying")
            "blocked" -> tr("受阻待拍板", "Blocked, needs decision")
            "done" -> tr("$masterName 已收口", "$masterName concluded")
            else -> tr("$masterName 统筹推进中", "$masterName coordinating")
        }
    } else {
        val sep = tr("，", ", ")
        topic.workerTaskIds.take(3).joinToString(sep) { wid ->
            val card = findCard(wid)
            val name = card?.who?.roleName?.takeIf { it.isNotEmpty() } ?: card?.who?.project?.takeIf { it.isNotEmpty() } ?: wid.take(10)
            val rec = topic.verifications.lastOrNull { it.taskId == wid }
            when {
                card?.column == "needs-you" -> tr("$name 等你决定", "$name waiting")
                rec != null -> if (rec.passed) tr("$name 已核验", "$name verified") else tr("$name 核验未过", "$name check failed")
                card?.column == "done" -> tr("$name 已回报", "$name reported")
                else -> tr("$name 推进中", "$name running")
            }
        }
    }

    val latestDebate = topic.debates.lastOrNull()

    Surface(
        shape = RoundedCornerShape(12.dp),
        color = ownwardColors.Surface2,
        border = BorderStroke(1.dp, if (needsYou) ownwardColors.Warn.copy(alpha = 0.45f) else ownwardColors.OutlineFaint),
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column(Modifier.padding(10.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            Row(
                Modifier.fillMaxWidth().clickable { manualOpen = !isOpen },
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Box(Modifier.size(8.dp).background(dotColor, CircleShape))
                Spacer(Modifier.width(8.dp))
                Text(topic.title, style = MaterialTheme.typography.bodySmall, fontWeight = FontWeight.SemiBold, maxLines = 1, overflow = TextOverflow.Ellipsis)
                Text(" · ", color = MaterialTheme.colorScheme.onSurfaceVariant)
                Text(workerDigest, style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f))
                if (latestDebate != null) {
                    val vTxt = when (latestDebate.verdict) {
                        "proceed" -> tr("建议推进", "Proceed")
                        "revise" -> tr("建议修订", "Revise")
                        else -> tr("建议暂缓", "Hold")
                    }
                    Text(
                        vTxt,
                        style = MaterialTheme.typography.labelSmall,
                        color = MaterialTheme.colorScheme.primary,
                        modifier = Modifier.padding(start = 4.dp).background(MaterialTheme.colorScheme.primary.copy(alpha = 0.12f), RoundedCornerShape(999.dp)).padding(horizontal = 6.dp, vertical = 2.dp),
                    )
                }
                if (needsYou) {
                    Text(
                        tr("需要你", "Needs you"),
                        style = MaterialTheme.typography.labelSmall,
                        color = ownwardColors.Warn,
                        modifier = Modifier.padding(start = 4.dp).background(ownwardColors.Warn.copy(alpha = 0.14f), RoundedCornerShape(999.dp)).padding(horizontal = 6.dp, vertical = 2.dp),
                    )
                }
                Text(if (isOpen) " ▾" else " ▸", style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
            }

            if (isOpen) {
                val summary = topic.summary?.takeIf { it.isNotBlank() } ?: topic.goal
                if (summary.isNotBlank()) {
                    Text(summary, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                }
                topic.workerTaskIds.forEach { wid ->
                    val card = findCard(wid)
                    val name = card?.who?.roleName?.takeIf { it.isNotEmpty() } ?: card?.who?.project?.takeIf { it.isNotEmpty() } ?: wid
                    val rec = topic.verifications.lastOrNull { it.taskId == wid }
                    Row(
                        Modifier.fillMaxWidth().clickable { onOpenTask(wid) }.padding(vertical = 3.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Text(name, style = MaterialTheme.typography.labelMedium, fontWeight = FontWeight.Medium)
                        Spacer(Modifier.width(6.dp))
                        val stTxt = when {
                            rec != null -> if (rec.passed) tr("Watcher 核验通过", "Watcher verified") else tr("Watcher 核验未过", "Watcher check failed")
                            card != null -> itemStatus(card).text
                            else -> wid
                        }
                        Text(stTxt, style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f))
                        Text("›", color = MaterialTheme.colorScheme.onSurfaceVariant)
                    }
                }
                if (latestDebate != null) {
                    Surface(shape = RoundedCornerShape(8.dp), color = ownwardColors.Surface1, modifier = Modifier.fillMaxWidth()) {
                        Column(Modifier.padding(8.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                            Text(
                                tr("双脑推演（审查引擎：${latestDebate.criticEngine.ifEmpty { "Critic" }}）", "Dual-brain review (${latestDebate.criticEngine.ifEmpty { "Critic" }})"),
                                style = MaterialTheme.typography.labelSmall,
                                fontWeight = FontWeight.Bold,
                                color = MaterialTheme.colorScheme.primary,
                            )
                            if (latestDebate.finalPlan.isNotBlank()) {
                                Text(latestDebate.finalPlan, style = MaterialTheme.typography.bodySmall)
                            }
                            latestDebate.risks.take(3).forEach { risk ->
                                Text("• $risk", style = MaterialTheme.typography.labelSmall, color = ownwardColors.Warn)
                            }
                        }
                    }
                }
                if (topic.masterTaskId.isNotEmpty()) {
                    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
                        TextButton(onClick = { onOpenTask(topic.masterTaskId) }) {
                            Text(tr("进入主控会话 ›", "Open lead session ›"), style = MaterialTheme.typography.labelSmall)
                        }
                    }
                }
            }
        }
    }
}
