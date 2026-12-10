package ai.ownward.app.ui

import ai.ownward.app.data.AgentState
import ai.ownward.app.data.Decision
import ai.ownward.app.data.ApprovalRuleView
import ai.ownward.app.data.OwnwardClient
import ai.ownward.app.data.PipelineDetail
import ai.ownward.app.data.PipelineRunView
import ai.ownward.app.data.WorkItem
import ai.ownward.app.data.WorkItemDetailLite
import ai.ownward.app.data.WorkNode
import ai.ownward.app.ui.theme.ownwardColors
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.SegmentedButton
import androidx.compose.material3.SegmentedButtonDefaults
import androidx.compose.material3.SingleChoiceSegmentedButtonRow
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

// 一件事页的三个视图里「结论」「过程」两个，和头部 / 分段控件；「对话」仍是 TaskDetailScreen 的主体。
// 纯逻辑在 ItemModel.kt。

/** 分段控件：结论 / 对话 / 过程（顺序同 web；默认对话） */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun ItemViewSwitch(view: String, onView: (String) -> Unit, processErrors: Int, modifier: Modifier = Modifier) {
    val labels = mapOf("conclusion" to tr("结论", "Result"), "chat" to tr("对话", "Chat"), "process" to tr("过程", "Process"))
    // 三等分的段放不下 200% 字号的「Process」（会拆成两行）：段内标签字号最多放大到 1.5 倍，且只占一行
    val fontScale = androidx.compose.ui.platform.LocalDensity.current.fontScale
    val labelStyle = MaterialTheme.typography.labelMedium.let { st ->
        if (fontScale > 1.5f) st.copy(fontSize = st.fontSize * (1.5f / fontScale)) else st
    }
    SingleChoiceSegmentedButtonRow(modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 4.dp)) {
        ai.ownward.app.ITEM_VIEWS.forEachIndexed { i, v ->
            SegmentedButton(
                selected = view == v,
                onClick = { onView(v) },
                shape = SegmentedButtonDefaults.itemShape(i, ai.ownward.app.ITEM_VIEWS.size),
                icon = {},
                label = {
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Text(labels[v] ?: v, style = labelStyle, maxLines = 1, softWrap = false)
                        // 出错数常驻在过程页签上（规则 12：失败不许折没）
                        if (v == "process" && processErrors > 0) Text(
                            " $processErrors", style = labelStyle, maxLines = 1, color = ownwardColors.Danger, fontWeight = FontWeight.Bold,
                        )
                    }
                },
            )
        }
    }
}

/** 头部的一句话状态（照 WorkModel.itemStatus）：等你 / 失败铺暖底 */
@Composable
fun ItemStatusRow(card: WorkItem?) {
    card ?: return
    Box(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 2.dp)) { StatusLine(itemStatus(card)) }
}

/* ---------------- 结论 ---------------- */
@Composable
fun ConclusionPane(detail: WorkItemDetailLite?, error: String?, contentPadding: PaddingValues) {
    var sel by rememberSaveable { mutableStateOf("") }
    val uri = LocalUriHandler.current
    LazyColumn(Modifier.fillMaxSize().hazeContent(), contentPadding = contentPadding) {
        val it = detail?.item
        val th = detail?.thread
        when {
            detail == null || (it == null && th == null) -> item {
                PaneState(error ?: if (detail == null) tr("正在载入…", "Loading…") else tr("还没有结论", "No result yet"))
            }
            // 线程卡：只画这一问与它的回答——同一个会话里问过别的事，不能串进来
            th != null -> {
                item { QuestionBlock(th.ask, th.startedAt) }
                val ans = threadAnswer(th.messages)
                item {
                    if (ans.isNotEmpty()) FinalBlock(ans)
                    else PaneState(if (detail.card?.column == "running") tr("还在办，办完结论会出现在这里", "Still working; the result will show up here when it's done") else tr("这一问还没有回答", "This question hasn't been answered yet"))
                }
            }
            !isCodePipeline(it!!.pipeline) -> item {
                val text = conclusionText(detail.report, it.final)
                if (text.isNotEmpty()) FinalBlock(text) else PaneState(if (it.turn == "running") tr("还在办，办完结论会出现在这里", "Still working; the result will show up here when it's done") else tr("还没有结论", "No result yet"))
            }
            else -> {
                val pl = it.pipeline!!
                item { NodeStrip(pl, sel) { st -> sel = if (sel == st) "" else st } }
                if (sel.isNotEmpty()) {
                    item {
                        Row(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 4.dp), verticalAlignment = Alignment.CenterVertically) {
                            Text(pl.runs.firstOrNull { r -> r.stage == sel }?.label ?: sel, style = MaterialTheme.typography.titleSmall, modifier = Modifier.weight(1f))
                            TextButton(onClick = { sel = "" }) { Text(tr("回到总览", "Back to overview")) }
                        }
                    }
                    val runs = runsOfStage(pl, sel)
                    items(runs.size) { i -> RunCard(runs[i]) }
                } else {
                    val boxes = overviewBoxes(pl)
                    if (boxes.isEmpty()) item { PaneState(tr("流水线刚开始，第一段的结论出来后显示在这里", "The pipeline just started; results appear here once the first stage finishes")) }
                    items(boxes.size) { i ->
                        val b = boxes[i]
                        OverviewCard(b) {
                            if (b.url.isNotEmpty()) runCatching { uri.openUri(b.url) }
                            else if (nodePickable(pl, b.stage)) sel = b.stage
                        }
                    }
                    // 非代码结论（最终答复）也摆在总览下面：流水线的最后一段回复
                    if (it.final.isNotEmpty()) item {
                        Text(tr("最终答复", "Final answer"), style = MaterialTheme.typography.titleSmall, modifier = Modifier.padding(start = 16.dp, top = 12.dp))
                        FinalBlock(it.final)
                    }
                }
            }
        }
    }
}

@Composable
private fun PaneState(text: String) {
    Text(
        text, style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant,
        modifier = Modifier.fillMaxWidth().padding(32.dp),
    )
}

@Composable
private fun QuestionBlock(ask: String, at: String) {
    Column(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 8.dp)) {
        Text(tr("我", "Me") + (if (at.isNotEmpty()) " · " + timeAgoIso(at) else ""), style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
        Surface(shape = RoundedCornerShape(14.dp), color = ownwardColors.UserBubble, modifier = Modifier.padding(top = 4.dp)) {
            UserMessageContent(
                text = ask,
                compact = true,
                modifier = Modifier.padding(horizontal = 12.dp, vertical = 8.dp),
            )
        }
    }
}

@Composable
private fun FinalBlock(text: String) {
    Box(Modifier.fillMaxWidth().then(copyOnLongPress { text }).padding(horizontal = 16.dp, vertical = 8.dp)) { MarkdownText(text) }
}

private fun nodeColor(state: String, c: OwnwardColorsLite): Color = when (state) {
    "done" -> c.ok
    "running" -> c.run
    "failed" -> c.bad
    "waiting" -> c.warn
    else -> c.dim
}

private data class OwnwardColorsLite(val ok: Color, val run: Color, val bad: Color, val warn: Color, val dim: Color)

/** 节点条：每段一颗，点开看那一段的产物（没有运行的段点不了） */
@Composable
private fun NodeStrip(pl: PipelineDetail, sel: String, onPick: (String) -> Unit) {
    val c = OwnwardColorsLite(ownwardColors.Accent, ownwardColors.Success, ownwardColors.Danger, ownwardColors.Warn, MaterialTheme.colorScheme.onSurfaceVariant)
    Row(
        Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()).padding(horizontal = 12.dp, vertical = 8.dp),
        horizontalArrangement = Arrangement.spacedBy(6.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        pl.nodes.forEachIndexed { i, n: WorkNode ->
            if (i > 0) Text("›", color = MaterialTheme.colorScheme.onSurfaceVariant)
            val pick = nodePickable(pl, n.stage)
            val col = nodeColor(n.state, c)
            Surface(
                shape = RoundedCornerShape(14.dp),
                color = if (sel == n.stage) col.copy(alpha = 0.22f) else col.copy(alpha = 0.10f),
                border = if (sel == n.stage) BorderStroke(1.dp, col) else null,
                modifier = if (pick) Modifier.clickable { onPick(n.stage!!) } else Modifier,
            ) {
                Row(Modifier.padding(horizontal = 10.dp, vertical = 5.dp), verticalAlignment = Alignment.CenterVertically) {
                    Box(Modifier.size(7.dp).background(col, CircleShape))
                    Spacer(Modifier.width(5.dp))
                    Text(n.label + (n.n?.takeIf { it > 1 }?.let { " ×$it" } ?: ""), style = MaterialTheme.typography.labelMedium,
                        color = if (pick) MaterialTheme.colorScheme.onSurface else MaterialTheme.colorScheme.onSurfaceVariant)
                }
            }
        }
    }
}

@Composable
private fun OverviewCard(b: OverviewBox, onClick: () -> Unit) {
    Surface(
        shape = RoundedCornerShape(12.dp), color = ownwardColors.Surface2, border = BorderStroke(1.dp, ownwardColors.OutlineFaint),
        modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 4.dp).clickable(onClick = onClick),
    ) {
        Column(Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
            Text(b.head, style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
            if (b.md) Box(Modifier.fillMaxWidth()) { MarkdownText(b.text.lines().take(12).joinToString("\n")) }
            else Text(b.text, style = MaterialTheme.typography.bodyMedium, maxLines = 6, overflow = TextOverflow.Ellipsis)
            if (b.sub.isNotEmpty()) Text(b.sub, style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
        }
    }
}

@Composable
private fun RunCard(r: PipelineRunView) {
    var open by remember { mutableStateOf(false) }
    val sections = remember(r) { artifactSections(r.artifacts) }
    Surface(
        shape = RoundedCornerShape(12.dp), color = ownwardColors.Surface2, border = BorderStroke(1.dp, ownwardColors.OutlineFaint),
        modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 4.dp),
    ) {
        Column(Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Text(r.label, style = MaterialTheme.typography.titleSmall)
                Spacer(Modifier.width(8.dp))
                Text(runMeta(r), style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
            if (r.followUp.isNotEmpty()) Text(tr("追加：", "Follow-up: ") + r.followUp, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
            if (r.note.isNotEmpty()) Text(r.note, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
            sections.forEach { s -> ArtSectionView(s) }
            if (r.summary.isNotEmpty()) {
                // 有产物时这一段的原话收起；没产物就直接露出来
                val shown = open || sections.isEmpty()
                TextButton(onClick = { open = !open }, contentPadding = PaddingValues(0.dp)) { Text(if (shown) tr("这一段的回复 ▴", "Reply for this stage ▴") else tr("这一段的回复 ▾", "Reply for this stage ▾"), style = MaterialTheme.typography.labelSmall) }
                if (shown) MarkdownText(r.summary)
            }
        }
    }
}

@Composable
private fun ArtSectionView(s: ArtSection) {
    val tone = when (s.tone) { "ok" -> ownwardColors.Success; "bad" -> ownwardColors.Danger; "warn" -> ownwardColors.Warn; else -> MaterialTheme.colorScheme.onSurface }
    when (s.kind) {
        "kv" -> Row {
            Text(s.head, style = MaterialTheme.typography.bodySmall, fontWeight = FontWeight.Bold, modifier = Modifier.width(72.dp))
            Text(s.text, style = MaterialTheme.typography.bodySmall, color = tone)
        }
        "md" -> Column {
            Text(s.head, style = MaterialTheme.typography.bodySmall, fontWeight = FontWeight.Bold)
            MarkdownText(s.text)
        }
        else -> Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
            Text(s.head, style = MaterialTheme.typography.bodySmall, fontWeight = FontWeight.Bold)
            s.items.forEach { x -> Text("· $x", style = MaterialTheme.typography.bodySmall, fontFamily = FontFamily.Monospace, fontSize = 12.sp) }
        }
    }
}

/* ---------------- 过程 ---------------- */
/**
 * 一次只看一轮：上一轮 / 下一轮；没选过看最新一轮。折叠沿用 foldToolRuns；失败的组默认展开，出错数常驻在轮次标题上（规则 12）。
 * 只看已经拿到的那部分消息（会话页 tail 400 条）；更早的轮在「对话」里点「加载更早」后这里也跟着有。
 */
@Composable
fun ProcessPane(state: AgentState?, client: OwnwardClient, contentPadding: PaddingValues) {
    val turns = remember(state?.messages) { splitTurns(state?.messages.orEmpty()) }
    var picked by rememberSaveable { mutableStateOf(-1) }
    val idx = if (picked in turns.indices) picked else turns.lastIndex
    LazyColumn(Modifier.fillMaxSize().hazeContent(), contentPadding = contentPadding) {
        if (turns.isEmpty()) { item { PaneState(if (state == null) tr("正在载入…", "Loading…") else tr("还没有过程", "No process yet")) }; return@LazyColumn }
        val t = turns[idx]
        val live = idx == turns.lastIndex && state?.turn == "running"
        item(key = "turn-head") {
            Row(Modifier.fillMaxWidth().padding(horizontal = 8.dp, vertical = 4.dp), verticalAlignment = Alignment.CenterVertically) {
                TextButton(enabled = idx > 0, onClick = { picked = idx - 1 }) { Text(tr("‹ 上一轮", "‹ Previous")) }
                Column(Modifier.weight(1f), horizontalAlignment = Alignment.CenterHorizontally) {
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Text(if (t.user == null) tr("开场", "Opening") else tr("第 ${t.n} 轮 / 共 ${turns.count { x -> x.user != null }} 轮", "Turn ${t.n} of ${turns.count { x -> x.user != null }}"), style = MaterialTheme.typography.labelMedium)
                        if (t.errors > 0) Text(tr(" · ${t.errors} 处出错", " · ${t.errors} failed"), style = MaterialTheme.typography.labelMedium, color = ownwardColors.Danger)
                        if (live) Text(tr(" · 进行中", " · in progress"), style = MaterialTheme.typography.labelMedium, color = ownwardColors.Success)
                    }
                    t.user?.let { u ->
                        Text(u.text.lineSequence().firstOrNull().orEmpty(), style = MaterialTheme.typography.labelSmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 1, overflow = TextOverflow.Ellipsis)
                    }
                }
                TextButton(enabled = idx < turns.lastIndex, onClick = { picked = if (idx + 1 == turns.lastIndex) -1 else idx + 1 }) { Text(tr("下一轮 ›", "Next ›")) }
            }
        }
        val feed = turnFeed(t, state?.omitted ?: 0)
        if (feed.isEmpty()) item(key = "turn-empty") { PaneState(if (live) tr("agent 正在想…", "The agent is thinking…") else tr("这一轮没有过程，直接回答了", "No process this turn; it answered directly")) }
        val allMsgs = state?.messages.orEmpty()
        val omitted = state?.omitted ?: 0
        items(feed.size, key = { "p-" + feed[it].index }) { i ->
            val f = feed[i]
            when (f) {
                is FeedItem.Tools -> ToolRunGroup(f.msgs, live = live && i == feed.lastIndex, initiallyOpen = feedErrors(f) > 0)
                is FeedItem.One -> DevMessageRow(f.msg, client, allMsgs = allMsgs, msgIndex = f.index - omitted, readOnlyAsk = true)
            }
        }
    }
}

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
