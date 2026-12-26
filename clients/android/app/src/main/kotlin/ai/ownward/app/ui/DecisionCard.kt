package ai.ownward.app.ui

import ai.ownward.app.data.PendingPerm
import ai.ownward.app.ui.theme.ownwardColors
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.selection.toggleable
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.RadioButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp

/**
 * 会话里的审批 / 提问卡（V3：pending[] 带 decisionId / policy / rememberLimit / question / options）。
 * 逻辑全在 DecisionModel.kt：「记住」能放多宽由 rememberOptions(rememberLimit) 定，禁用的项写明原因；
 * 提交后的状态由 nextPhase 推（409 已收敛 = 「已在别处处理」，灰着，不当错误）。
 */
@Composable
fun DecisionCard(
    perm: PendingPerm,
    phase: CardPhase,
    onSubmit: (choice: String, answer: String, remember: String) -> Unit,
) {
    val kind = pendingKind(perm)
    val busy = phase is CardPhase.Submitting
    Surface(
        shape = MaterialTheme.shapes.large,
        color = MaterialTheme.colorScheme.surfaceVariant,
        modifier = Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 4.dp),
    ) {
        Column(Modifier.padding(12.dp)) {
            // 卡头（谁在问 / 要批什么 + 为什么问你）合成一个可读元素，标成标题，TalkBack 能按标题跳卡
            Column(Modifier.semantics(mergeDescendants = true) { heading() }) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                StatusDot(ownwardColors.Warn)
                Spacer(Modifier.width(8.dp))
                Text(
                    when (kind) {
                        "question" -> tr("agent 在问你", "The agent is asking you")
                        "signoff" -> tr("需要你拍板", "Needs your sign-off")
                        "bash" -> tr("要你批准：Bash", "Needs your approval: Bash")
                        else -> tr("要你批准：", "Needs your approval: ") + perm.toolName
                    },
                    style = MaterialTheme.typography.labelLarge,
                    color = ownwardColors.Warn,
                )
                if (kind == "question" && questionOf(perm).multiSelect) {
                    Spacer(Modifier.width(6.dp))
                    Text(tr("可多选", "Multiple choice"), style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                }
            }
            val why = policyWhy(perm)
            if (why.isNotEmpty()) {
                Spacer(Modifier.height(4.dp))
                Text(tr("为什么问你：$why", "Why you're asked: $why"), style = MaterialTheme.typography.bodySmall, color = ownwardColors.Warn)
            }
            }
            Spacer(Modifier.height(6.dp))
            when (phase) {
                is CardPhase.Settled -> {
                    Text(
                        when (kind) {
                            "question" -> questionOf(perm).question
                            "signoff" -> signoffOf(perm).title
                            else -> perm.brief
                        },
                        style = MaterialTheme.typography.bodyMedium,
                        maxLines = 3,
                    )
                    Spacer(Modifier.height(6.dp))
                    val base = settledText(phase, if (phase.by == "you") tr("刚刚", "just now") else "")
                    val suffix = if (phase.choice != "allow" && !phase.answer.isNullOrBlank()) " · ${phase.answer}" else ""
                    Text(
                        base + suffix,
                        // 答完 / 别处答了：读屏主动播报一次
                        modifier = Modifier.semantics { liveRegion = LiveRegionMode.Polite },
                        style = MaterialTheme.typography.bodySmall,
                        color = if (phase.by == "you") ownwardColors.Success else MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
                else -> {
                    // 请求号相同也可能已换题。题干、选项、工具参数改变时清掉旧选择、理由和记住范围。
                    androidx.compose.runtime.key(perm) {
                        when (kind) {
                            "question" -> QuestionBody(perm, busy, onSubmit)
                            "signoff" -> SignoffBody(perm, busy, onSubmit)
                            else -> ToolBody(perm, busy, onSubmit)
                        }
                    }
                    if (phase is CardPhase.Error) {
                        Spacer(Modifier.height(6.dp))
                        Text(phase.msg, style = MaterialTheme.typography.bodySmall, color = ownwardColors.Danger,
                            modifier = Modifier.semantics { liveRegion = LiveRegionMode.Polite })
                    }
                }
            }
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun ToolBody(perm: PendingPerm, busy: Boolean, onSubmit: (String, String, String) -> Unit) {
    val body = (perm.input as? kotlinx.serialization.json.JsonObject)?.get("command")
        ?.let { (it as? kotlinx.serialization.json.JsonPrimitive)?.content }
        ?: perm.brief.substringAfter(": ", perm.brief)
    val longBody = body.lines().size > 8 || body.length > 400
    var bodyExpanded by rememberSaveable(perm.requestId) { mutableStateOf(false) }
    SelectionContainer {
        Text(
            body,
            style = MaterialTheme.typography.bodySmall.copy(fontFamily = FontFamily.Monospace),
            maxLines = if (longBody && !bodyExpanded) 8 else Int.MAX_VALUE,
            overflow = if (longBody && !bodyExpanded) TextOverflow.Ellipsis else TextOverflow.Clip,
        )
    }
    if (longBody) {
        TextButton(onClick = { bodyExpanded = !bodyExpanded }) {
            Text(
                if (bodyExpanded) tr("收起", "Collapse") else tr("展开完整命令", "Show full command"),
                style = MaterialTheme.typography.labelSmall,
            )
        }
    }
    Spacer(Modifier.height(8.dp))
    var remember by rememberSaveable(perm.requestId) { mutableStateOf("") }
    var reason by rememberSaveable(perm.requestId) { mutableStateOf("") }
    val opts = rememberOptions(perm.rememberLimit)
    // 「记住」是一组单选：整行一个焦点（Role.RadioButton，TalkBack 念「已选中 / 未选中」），禁用的项把原因写进 stateDescription
    Column(Modifier.selectableGroup()) {
        opts.forEach { o ->
            Row(
                verticalAlignment = Alignment.CenterVertically,
                modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp)
                    .selectable(selected = remember == o.value, enabled = !o.disabled && !busy, role = Role.RadioButton) { remember = o.value }
                    .semantics { if (o.disabled) stateDescription = tr("不可选", "Unavailable") + (o.why?.let { tr("：$it", ": $it") } ?: "") },
            ) {
                RadioButton(selected = remember == o.value, onClick = null, enabled = !o.disabled && !busy)
                Spacer(Modifier.width(8.dp))
                Text(
                    o.label,
                    style = MaterialTheme.typography.bodySmall,
                    color = if (o.disabled) MaterialTheme.colorScheme.onSurfaceVariant.copy(alpha = 0.5f) else MaterialTheme.colorScheme.onSurface,
                )
            }
        }
        // 禁用的项为什么禁用：说一次（几项的原因相同）
        opts.firstOrNull { it.disabled && it.why != null }?.why?.let {
            Text(it, style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
        }
        if (remember.isNotEmpty()) perm.remember?.let {
            Text(tr("记住的是", "Remembers ") + it.scopeText(), style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
        }
    }
    Spacer(Modifier.height(6.dp))
    OutlinedTextField(
        value = reason, onValueChange = { reason = it },
        placeholder = { Text(tr("拒绝理由（可选，会告诉 agent）", "Reason for denying (optional, sent to the agent)")) },
        modifier = Modifier.fillMaxWidth(), singleLine = true,
        textStyle = MaterialTheme.typography.bodySmall, enabled = !busy,
    )
    Spacer(Modifier.height(8.dp))
    // 允许 / 拒绝：读屏念出批的是什么、记不记住（stateDescription），拒绝带不带理由。窄屏 / 大字号时换行，不横向滚出屏幕
    val what = clipLine(body, 60)
    val rememberLabel = opts.firstOrNull { it.value == remember }?.label.orEmpty()
    FlowRow(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        Button(
            onClick = { onSubmit("allow", "", remember) }, enabled = !busy,
            colors = ButtonDefaults.buttonColors(containerColor = ownwardColors.Success),
            modifier = Modifier.semantics {
                contentDescription = tr("允许：$what", "Allow: $what")
                stateDescription = if (busy) tr("提交中", "Submitting") else rememberLabel
            },
        ) { Text(if (busy) tr("提交中…", "Submitting…") else tr("允许", "Allow")) }
        OutlinedButton(
            onClick = { onSubmit("deny", reason, "") }, enabled = !busy,
            colors = ButtonDefaults.outlinedButtonColors(contentColor = ownwardColors.Danger),
            modifier = Modifier.semantics {
                contentDescription = tr("拒绝：$what", "Deny: $what")
                stateDescription = if (reason.isBlank()) tr("不附理由", "No reason given") else tr("附理由：$reason", "With reason: $reason")
            },
        ) { Text(tr("拒绝", "Deny")) }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun SignoffBody(perm: PendingPerm, busy: Boolean, onSubmit: (String, String, String) -> Unit) {
    val s = signoffOf(perm)
    val stateKey = perm.decisionId ?: perm.requestId
    var selected by rememberSaveable(stateKey) { mutableStateOf("") }
    var reason by rememberSaveable(stateKey) { mutableStateOf("") }
    val activeOption = if (s.options.any { it.label == selected }) selected else ""
    val accent = MaterialTheme.colorScheme.primary

    Text(s.title, style = MaterialTheme.typography.bodyMedium, fontWeight = FontWeight.SemiBold)
    if (s.summary.isNotEmpty()) {
        Spacer(Modifier.height(4.dp))
        SelectionContainer {
            Text(s.summary, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
        }
    }
    if (s.options.isNotEmpty()) {
        Spacer(Modifier.height(8.dp))
        Column(Modifier.selectableGroup(), verticalArrangement = Arrangement.spacedBy(6.dp)) {
            s.options.forEach { opt ->
                val on = activeOption == opt.label
                Surface(
                    shape = MaterialTheme.shapes.medium,
                    color = if (on) accent.copy(alpha = 0.14f) else MaterialTheme.colorScheme.surface,
                    border = BorderStroke(1.dp, if (on) accent.copy(alpha = 0.6f) else ownwardColors.OutlineFaint),
                    modifier = Modifier
                        .fillMaxWidth()
                        .heightIn(min = 48.dp)
                        .selectable(selected = on, enabled = !busy, role = Role.RadioButton) { selected = opt.label },
                ) {
                    Row(Modifier.padding(horizontal = 8.dp, vertical = 6.dp), verticalAlignment = Alignment.CenterVertically) {
                        RadioButton(selected = on, onClick = null, enabled = !busy)
                        Spacer(Modifier.width(8.dp))
                        Column(Modifier.weight(1f)) {
                            Text(
                                opt.label,
                                style = MaterialTheme.typography.bodyMedium,
                                color = if (on) accent else MaterialTheme.colorScheme.onSurface,
                            )
                            if (opt.description.isNotBlank()) {
                                Text(opt.description, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                            }
                        }
                    }
                }
            }
        }
    }
    if (signoffNeedsConfirm(s.gate, activeOption, s.options)) {
        signoffConfirmMessage(s.gate)?.let { warn ->
            Spacer(Modifier.height(6.dp))
            Text(warn, style = MaterialTheme.typography.bodySmall, color = ownwardColors.Warn)
        }
    }
    Spacer(Modifier.height(6.dp))
    Text(
        tr("拍板没有「记住」：每次都要你亲手选", "Sign-offs cannot be remembered; choose each time"),
        style = MaterialTheme.typography.labelSmall,
        color = MaterialTheme.colorScheme.onSurfaceVariant,
    )
    Spacer(Modifier.height(6.dp))
    OutlinedTextField(
        value = reason,
        onValueChange = { reason = it },
        placeholder = { Text(tr("搁置理由（可选，会告诉 agent）", "Reason for shelving (optional, sent to the agent)")) },
        modifier = Modifier.fillMaxWidth(),
        singleLine = true,
        textStyle = MaterialTheme.typography.bodySmall,
        enabled = !busy,
    )
    Spacer(Modifier.height(8.dp))
    FlowRow(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        Button(
            onClick = { if (activeOption.isNotEmpty()) onSubmit("answer", activeOption, "") },
            enabled = !busy && activeOption.isNotEmpty(),
            colors = ButtonDefaults.buttonColors(containerColor = ownwardColors.Success),
            modifier = Modifier.semantics {
                stateDescription = when {
                    busy -> tr("提交中", "Submitting")
                    activeOption.isEmpty() -> tr("请先选一个选项", "Select an option first")
                    else -> tr("已选：$activeOption", "Selected: $activeOption")
                }
            },
        ) { Text(if (busy) tr("提交中…", "Submitting…") else tr("确认提交", "Submit choice")) }
        OutlinedButton(
            onClick = { onSubmit("deny", reason, "") },
            enabled = !busy,
            colors = ButtonDefaults.outlinedButtonColors(contentColor = ownwardColors.Danger),
            modifier = Modifier.semantics {
                stateDescription = if (reason.isBlank()) tr("不附理由", "No reason given") else tr("附理由：$reason", "With reason: $reason")
            },
        ) { Text(tr("搁置", "Shelve")) }
    }
}

@Composable
private fun QuestionBody(perm: PendingPerm, busy: Boolean, onSubmit: (String, String, String) -> Unit) {
    val q = questionOf(perm)
    var picked by rememberSaveable(perm.requestId) { mutableStateOf(listOf<String>()) }
    var freeText by rememberSaveable(perm.requestId) { mutableStateOf("") }
    Text(q.question, style = MaterialTheme.typography.bodyMedium)
    Spacer(Modifier.height(8.dp))
    Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
        q.options.forEach { opt ->
            val on = opt.label in picked
            Surface(
                shape = MaterialTheme.shapes.medium,
                color = if (on) MaterialTheme.colorScheme.primary.copy(alpha = 0.18f) else MaterialTheme.colorScheme.surface,
                // 多选是复选框（念勾没勾），单选点了就答（按钮）；选项和说明合成一个元素
                modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp).then(
                    if (q.multiSelect) Modifier.toggleable(value = on, enabled = !busy, role = Role.Checkbox) {
                        picked = if (on) picked - opt.label else picked + opt.label
                    } else Modifier.clickable(enabled = !busy, role = Role.Button, onClickLabel = tr("用这个回答", "Answer with this")) {
                        onSubmit("answer", opt.label, "")
                    },
                ),
            ) {
                Column(Modifier.padding(10.dp)) {
                    Text(
                        (if (q.multiSelect) (if (on) "☑ " else "☐ ") else "") + opt.label,
                        style = MaterialTheme.typography.bodyMedium,
                        color = if (on) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.onSurface,
                    )
                    if (opt.description.isNotBlank()) Text(
                        opt.description, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
            }
        }
        if (q.multiSelect && q.options.isNotEmpty()) {
            Button(onClick = { onSubmit("answer", multiAnswer(picked), "") }, enabled = !busy && picked.isNotEmpty()) {
                Text(tr("确认所选", "Confirm selection") + if (picked.isNotEmpty()) " (${picked.size})" else "")
            }
        }
        Row(verticalAlignment = Alignment.CenterVertically) {
            OutlinedTextField(
                value = freeText, onValueChange = { freeText = it },
                placeholder = { Text(tr("自己写回答…", "Write your own answer…")) },
                modifier = Modifier.weight(1f), textStyle = MaterialTheme.typography.bodySmall, enabled = !busy,
            )
            TextButton(onClick = { if (freeText.isNotBlank()) onSubmit("answer", freeText, "") }, enabled = !busy) { Text(tr("回答", "Answer")) }
        }
        // 跳过 = deny（自写的话作为理由回给 agent）
        TextButton(onClick = { onSubmit("deny", freeText, "") }, enabled = !busy) { Text(tr("跳过", "Skip")) }
    }
}
