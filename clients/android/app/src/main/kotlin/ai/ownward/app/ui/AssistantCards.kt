package ai.ownward.app.ui

import ai.ownward.app.data.AskUserPick
import ai.ownward.app.data.AssistantActivity
import ai.ownward.app.data.AssistantAskUser
import ai.ownward.app.data.DevMsg
import ai.ownward.app.ui.theme.ownwardColors
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material3.Button
import androidx.compose.material3.Checkbox
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.RadioButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.rotate
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

// 主助手页的两张卡（web AskUserCard.tsx / AssistantView.tsx 的 ConsultCard 同口径；纯逻辑在 AskModel.kt / AssistantModel.kt）：
// - ask_user 卡：每题一个标题（header 小标签、多选题标「可多选」）+ 选项（推荐项带「推荐」、一开始就选上、说明一行灰字），
//   「提交」一次交全部（每题都选了才能点）；也可以直接在输入框打字回答，卡照样留着能点。提交过就只读、显示选了什么。
//   读屏：单选题是一组 Role.RadioButton（selectableGroup），多选题每项 Role.Checkbox，念「已选中 / 未选中」；整项（选项 + 推荐 + 说明）一个焦点。
// - 「了解情况」卡：主助手回答前问了哪些角色。有在问的就展开；都结束了折成一行「问了 ERP、web-portal」，失败 / 超时的条数留在折叠行上（规则 10 不许折没）。

/** 「简化模式」芯片：页头一枚（mode=simple），回话上 mode=simple 也标一枚 */
@Composable
fun SimpleModeChip() {
    val why = tr("长期会话不可用，正在用一次性分派", "Long-running session unavailable; using one-shot dispatch")
    Text(
        tr("简化模式", "Simple mode"), style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant,
        modifier = Modifier
            .background(ownwardColors.Surface3, RoundedCornerShape(6.dp))
            .padding(horizontal = 6.dp, vertical = 2.dp)
            .semantics { contentDescription = tr("简化模式：$why", "Simple mode: $why") },
    )
}

@Composable
private fun SmallTag(text: String, color: androidx.compose.ui.graphics.Color, bg: androidx.compose.ui.graphics.Color) {
    Text(text, style = MaterialTheme.typography.labelSmall, color = color,
        modifier = Modifier.background(bg, RoundedCornerShape(6.dp)).padding(horizontal = 6.dp, vertical = 1.dp))
}

/* ---------------- ask_user 卡 ---------------- */
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun AskUserCard(
    card: AssistantAskUser,
    title: String? = null,
    readOnly: Boolean = false,
    hintText: String? = null,
    onSubmit: (suspend (text: String, picks: List<AskUserPick>) -> Boolean)? = null,
) {
    var picks by remember(card.id) { mutableStateOf(AskDrafts.picks(card.id) ?: askInitialPicks(card)) }
    var sending by remember(card.id) { mutableStateOf(false) }
    var sent by remember(card.id) { mutableStateOf(AskDrafts.isSent(card.id)) }
    val scope = rememberCoroutineScope()
    val done = card.answer
    // 提交过：显示当时选的（服务端投影的 answer）；刚提交、还没轮询到的那一两秒按本地选的画、键都锁住
    val shown = askShownPicks(card, picks)
    val locked = readOnly || onSubmit == null || done != null || sent || sending
    val complete = askComplete(card, picks)
    val accent = MaterialTheme.colorScheme.primary
    val pendingTitle = title ?: tr("开工前需要你定", "Decide before work starts")
    val freeHint = hintText ?: tr("也可以点「接着这件事说」补充回答", "Or tap “Follow up” below to reply freely")
    Surface(
        shape = RoundedCornerShape(12.dp), color = ownwardColors.Surface2,
        border = BorderStroke(1.dp, if (done == null && !sent) ownwardColors.Warn.copy(alpha = 0.5f) else ownwardColors.OutlineFaint),
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column(Modifier.padding(10.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
            Text(
                if (done != null) {
                    (if (done.freeform) tr("已通过消息回答", "Answered via message") else tr("已回答", "Answered")) +
                        (timeAgoIso(done.ts).takeIf { it.isNotEmpty() }?.let { " · $it" } ?: "")
                } else pendingTitle,
                style = MaterialTheme.typography.labelMedium, fontWeight = FontWeight.Bold,
                color = if (done != null) MaterialTheme.colorScheme.onSurfaceVariant else ownwardColors.Warn,
                modifier = Modifier.semantics { heading() },
            )
            card.questions.forEach { q ->
                val cur = shown[q.id].orEmpty()
                Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalArrangement = Arrangement.spacedBy(4.dp),
                        modifier = Modifier.semantics(mergeDescendants = true) { heading() }) {
                        q.header?.takeIf { it.isNotBlank() }?.let { SmallTag(it, MaterialTheme.colorScheme.onSurfaceVariant, ownwardColors.Surface3) }
                        Text(q.question, style = MaterialTheme.typography.bodyMedium, fontWeight = FontWeight.SemiBold)
                        if (q.multiSelect) Text(tr("可多选", "Multiple choice"), style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant,
                            modifier = Modifier.align(Alignment.CenterVertically))
                    }
                    Column(
                        if (q.multiSelect) Modifier else Modifier.selectableGroup(),
                        verticalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        q.options.forEach { o ->
                            val on = o.label in cur
                            val pick = { picks = picks + (q.id to askToggle(q, picks[q.id].orEmpty(), o.label)); AskDrafts.setPicks(card.id, picks) }
                            Surface(
                                shape = RoundedCornerShape(10.dp),
                                color = if (on) accent.copy(alpha = 0.12f) else MaterialTheme.colorScheme.surface,
                                border = BorderStroke(1.dp, if (on) accent.copy(alpha = 0.6f) else ownwardColors.OutlineFaint),
                                modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp).then(
                                    if (q.multiSelect) Modifier.toggleable(value = on, enabled = !locked, role = Role.Checkbox) { pick() }
                                    else Modifier.selectable(selected = on, enabled = !locked, role = Role.RadioButton) { pick() },
                                ),
                            ) {
                                Row(Modifier.padding(horizontal = 6.dp, vertical = 6.dp), verticalAlignment = Alignment.CenterVertically) {
                                    // 勾 / 圈只是画出来的状态，点击与读屏都在整项上（onClick / onCheckedChange 给 null）
                                    if (q.multiSelect) Checkbox(checked = on, onCheckedChange = null, enabled = !locked, modifier = Modifier.padding(6.dp))
                                    else RadioButton(selected = on, onClick = null, enabled = !locked, modifier = Modifier.padding(6.dp))
                                    Spacer(Modifier.width(6.dp))
                                    Column(Modifier.weight(1f)) {
                                        FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                                            Text(o.label, style = MaterialTheme.typography.bodyMedium, fontWeight = FontWeight.SemiBold,
                                                color = if (on) accent else MaterialTheme.colorScheme.onSurface)
                                            if (o.recommended) SmallTag(tr("推荐", "Recommended"), accent, accent.copy(alpha = 0.12f))
                                        }
                                        if (o.description.isNotBlank()) Text(o.description, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                                    }
                                }
                            }
                        }
                    }
                    if (done != null && !done.freeform && cur.isEmpty()) Text(tr("没选，按默认", "Not chosen, go with the default"), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                }
            }
            if (done == null && !readOnly && onSubmit != null) FlowRow(horizontalArrangement = Arrangement.spacedBy(10.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                Button(
                    enabled = !locked && complete,
                    onClick = {
                        if (locked || !complete) return@Button
                        sending = true
                        val list = askPickList(card, picks)
                        scope.launch {
                            val ok = runCatching { onSubmit(askAnswerText(card, list), list) }.getOrElse { if (it is kotlinx.coroutines.CancellationException) throw it; false }
                            sending = false
                            if (ok) { sent = true; AskDrafts.markSent(card.id) }
                        }
                    },
                    modifier = Modifier.semantics {
                        if (!complete && !locked) stateDescription = tr("每题都选了才能提交", "Pick an option for every question first")
                    },
                ) { Text(if (sending) tr("正在提交…", "Submitting…") else if (sent) tr("已提交", "Submitted") else tr("提交", "Submit")) }
                Text(freeHint, style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.align(Alignment.CenterVertically))
            }
        }
    }
}

/** 会话内结构化提问卡（对齐 web AskUserCard.tsx 的 SessionAskCard） */
@Composable
fun SessionAskCard(
    card: AssistantAskUser,
    msgs: List<DevMsg>,
    askIndex: Int,
    readOnly: Boolean,
    onSubmit: (suspend (text: String) -> Boolean)? = null,
) {
    val answer = remember(card, msgs, askIndex) { resolveSessionAskAnswer(card, msgs, askIndex) }
    val resolved = if (answer != null) card.copy(answer = answer) else card
    AskUserCard(
        card = resolved,
        title = tr("需要你确认", "Needs your confirmation"),
        readOnly = readOnly,
        hintText = tr("也可以直接在下方输入框回复", "Or reply directly in the input box below"),
        onSubmit = if (readOnly || onSubmit == null) null else { text, _ -> onSubmit(text) },
    )
}

/* ---------------- 了解情况 ---------------- */
@Composable
private fun toneColor(tone: String) = when (tone) {
    "bad" -> ownwardColors.Danger
    else -> MaterialTheme.colorScheme.onSurfaceVariant   // 超时不是「需要你」，不用暖色；在问的也只是次要色
}

/** 一问下面的「了解情况」卡；other = 对不上哪一问的那些（「其他了解情况」块，画在对话最末），头上多一个「其他了解情况」 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun ConsultCard(list: List<AssistantActivity>, other: Boolean = false) {
    val running = list.any { it.state == "running" }
    var manual by remember { mutableStateOf<Boolean?>(null) }
    val open = manual ?: running
    val tally = consultTally(list)
    val title = if (running) tr("正在了解情况", "Checking with roles") else tr("问了 ${joinNames(consultRoles(list))}", "Asked ${joinNames(consultRoles(list))}")
    Surface(
        shape = RoundedCornerShape(12.dp), color = ownwardColors.Surface2, border = BorderStroke(1.dp, ownwardColors.OutlineFaint),
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column {
            Row(
                Modifier.fillMaxWidth().heightIn(min = 48.dp)
                    .clickable(role = Role.Button, onClickLabel = if (open) tr("收起", "Collapse") else tr("展开", "Expand")) { manual = !open }
                    .semantics { stateDescription = if (open) tr("已展开", "Expanded") else tr("已收起", "Collapsed") }
                    .padding(horizontal = 10.dp, vertical = 8.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text("›", color = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.rotate(if (open) 90f else 0f))
                Spacer(Modifier.width(8.dp))
                FlowRow(Modifier.weight(1f), horizontalArrangement = Arrangement.spacedBy(6.dp), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                    if (other) SmallTag(tr("其他了解情况", "Other role checks"), MaterialTheme.colorScheme.onSurfaceVariant, ownwardColors.Surface3)
                    Text(title, style = MaterialTheme.typography.bodySmall, fontWeight = FontWeight.SemiBold)
                    if (!running && tally.bad > 0) Text(tr("${tally.bad} 条失败", "${tally.bad} failed"), style = MaterialTheme.typography.labelSmall, color = ownwardColors.Danger)
                    if (!running && tally.timeout > 0) Text(tr("${tally.timeout} 条超时", "${tally.timeout} timed out"), style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                }
            }
            if (open) Column(Modifier.padding(start = 10.dp, end = 10.dp, bottom = 8.dp)) { list.forEach { a -> androidx.compose.runtime.key(a.id) { ConsultRow(a) } } }
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun ConsultRow(a: AssistantActivity) {
    var open by remember { mutableStateOf(false) }
    val s = consultStatus(a)
    val name = a.roleName.ifEmpty { a.roleId }
    // 在问的秒表：1s 一跳，只在 running 时走
    var now by remember { mutableLongStateOf(System.currentTimeMillis()) }
    LaunchedEffect(a.state, a.startedAt) {
        while (a.state == "running") { now = System.currentTimeMillis(); delay(1000) }
    }
    val status = s.label + if (a.state == "running") " · " + elapsedText(consultElapsed(a, now)) else ""
    Column(Modifier.fillMaxWidth()) {
        Row(
            Modifier.fillMaxWidth().heightIn(min = 48.dp)
                .clickable(role = Role.Button, onClickLabel = if (open) tr("收起", "Collapse") else tr("看问题与答复", "Show question and answer")) { open = !open }
                .semantics { stateDescription = if (open) tr("已展开", "Expanded") else tr("已收起", "Collapsed") }
                .padding(vertical = 6.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Box(Modifier.size(8.dp).background(hexColor(roleColor(name)), CircleShape))
            Spacer(Modifier.width(8.dp))
            Column(Modifier.weight(1f)) {
                FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text(name, style = MaterialTheme.typography.bodySmall, fontWeight = FontWeight.Bold)
                    Text(status, style = MaterialTheme.typography.labelSmall, color = toneColor(s.tone),
                        modifier = if (a.state == "running") Modifier.semantics { liveRegion = LiveRegionMode.Polite } else Modifier)
                }
                Text(questionHead(a.question), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 2,
                    overflow = androidx.compose.ui.text.style.TextOverflow.Ellipsis)
            }
        }
        if (open) Column(Modifier.fillMaxWidth().padding(start = 16.dp, bottom = 6.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
            Text(tr("问：", "Asked: ") + a.question, style = MaterialTheme.typography.bodySmall)
            val ans = a.answer
            when {
                // 答复长按可选字：答上了的（含超时后迟到的）按 markdown 画，超时 / 失败的一句原因是纯文本
                !ans.isNullOrEmpty() -> SelectionContainer {
                    if (consultAnswerIsMd(a)) MarkdownText(ans) else Text(ans, style = MaterialTheme.typography.bodySmall, color = toneColor(s.tone))
                }
                a.state == "running" -> Text(tr("还没答", "No answer yet"), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
        }
    }
}
