package ai.ownward.app.ui

import ai.ownward.app.data.ApprovalRuleView
import ai.ownward.app.data.Decision
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp

/* ---------------- (i) 信息页的「审批」一节 ---------------- */
@Composable
fun ApprovalInfoSection(rules: List<ApprovalRuleView>?, decided: List<Decision>?, onRevoke: ((ApprovalRuleView) -> Unit)? = null) {
    Text(tr("本任务记住的规则", "Rules remembered for this task"), style = MaterialTheme.typography.labelLarge, modifier = Modifier.padding(top = 12.dp, bottom = 4.dp))
    when {
        rules == null -> Text(tr("读取中…", "Loading…"), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
        rules.isEmpty() -> Text(tr("没有（在审批卡上选「记住：本任务」会记在这里）", "None (choose “Remember: this task” on an approval card to add one)"), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
        else -> rules.forEach { r ->
            Row(Modifier.fillMaxWidth().padding(vertical = 2.dp), verticalAlignment = Alignment.CenterVertically) {
                Column(Modifier.weight(1f)) {
                    Text((if (r.kind == "bash") tr("命令 ", "Command ") else tr("工具 ", "Tool ")) + r.pattern, style = MaterialTheme.typography.bodySmall, fontFamily = FontFamily.Monospace)
                    Text(listOf(if (r.expiresAt != null) tr("2 小时内", "For 2 hours") else tr("本任务", "This task"), if (r.hits > 0) tr("自动放行 ${r.hits} 次", "Auto-allowed ${r.hits} times") else "").filter { it.isNotEmpty() }.joinToString(" · "),
                        style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                }
                if (onRevoke != null) OutlinedButton(onClick = { onRevoke(r) }, contentPadding = PaddingValues(horizontal = 10.dp)) { Text(tr("撤销", "Revoke"), style = MaterialTheme.typography.labelSmall) }
            }
        }
    }
    Text(tr("最近 10 条已决定", "Last 10 decided"), style = MaterialTheme.typography.labelLarge, modifier = Modifier.padding(top = 12.dp, bottom = 4.dp))
    when {
        decided == null -> Text(tr("读取中…", "Loading…"), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
        decided.isEmpty() -> Text(tr("还没有", "None yet"), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
        else -> decided.forEach { d ->
            val o = outcomeText(d)
            Column(Modifier.fillMaxWidth().padding(vertical = 3.dp)) {
                Text(
                    pendingSentence(d)
                        .removePrefix(tr("需要你批准 ", "Needs your approval: "))
                        .removePrefix(tr("等你回答：", "Waiting for your answer: "))
                        .removePrefix(tr("等你拍板：", "Waiting for your sign-off: ")),
                    style = MaterialTheme.typography.bodySmall,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                Text(listOf(o.by, o.what, d.outcome?.at?.let { timeAgoIso(it) }.orEmpty()).filter { it.isNotEmpty() }.joinToString(" · "),
                    style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
        }
    }
}
