package ai.ownward.app.ui

import ai.ownward.app.data.AssistantMsg
import ai.ownward.app.data.DevMsg
import ai.ownward.app.data.MessageQuote
import ai.ownward.app.ui.theme.ownwardColors
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Close
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.listSaver
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp

private const val QUOTE_LIMIT = 4000

// 只给单条消息的可见正文建引用。任务不能拿当前窗口的行号充当来源 ID。
internal fun DevMsg.quoteSource(body: String = text): MessageQuote? =
    if (quoteId.isNullOrBlank() || role !in setOf("user", "assistant") || askUser != null || body.isBlank()) null
    else MessageQuote(quoteId, role, body)

internal fun AssistantMsg.quoteSource(body: String = text): MessageQuote? =
    if (id.isBlank() || role !in setOf("user", "assistant") || divider || askUser != null ||
        isRealErrorMsg(this) || body.isBlank()) null
    else MessageQuote(id, role, body)

data class QuoteDraft(val scope: String, val quote: MessageQuote, val truncated: Boolean) {
    fun allowsReply(input: String, target: String?) = scope == target && validQuoteReply(input)

    companion object {
        val saver = listSaver<QuoteDraft?, Any>(
            save = { if (it == null) emptyList() else listOf(it.scope, it.quote.messageId, it.quote.role, it.quote.text, it.truncated) },
            restore = { QuoteDraft(it[0] as String, MessageQuote(it[1] as String, it[2] as String, it[3] as String), it[4] as Boolean) },
        )
    }
}

internal fun MessageQuote.draft(scope: String, selected: String = text): QuoteDraft? {
    if (scope.isBlank() || messageId.isBlank() || role !in setOf("user", "assistant")) return null
    val value = selected.trim()
    if (value.isEmpty()) return null
    val truncated = value.length > QUOTE_LIMIT
    var end = value.length.coerceAtMost(QUOTE_LIMIT)
    if (value[end - 1].isHighSurrogate()) end--
    val body = value.take(end).trimEnd()
    return if (body.isBlank()) null else QuoteDraft(scope, copy(text = body), truncated)
}

// 只对这次新写的话识别命令。引文即使是 /new 也只是背景。
internal fun validQuoteReply(input: String): Boolean {
    val text = input.trimStart()
    return text.isNotEmpty() && !(text.length > 1 && text[0] == '/' && !text[1].isWhitespace())
}

@Composable
internal fun QuotePreview(
    quote: MessageQuote,
    truncated: Boolean = false,
    onRemove: (() -> Unit)? = null,
    busy: Boolean = false,
) {
    val label = (if (quote.role == "user") tr("引用我", "Quoting me") else tr("引用助手", "Quoting assistant")) +
        (if (truncated) tr(" · 仅引用开头部分", " · Beginning only") else "")
    var expanded by remember(quote) { mutableStateOf(false) }
    Row(
        Modifier.fillMaxWidth().padding(vertical = 4.dp).height(IntrinsicSize.Min),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Spacer(Modifier.fillMaxHeight().width(2.dp).background(ownwardColors.TextDim))
        Column(Modifier.weight(1f).clickable { expanded = true }.padding(horizontal = 10.dp, vertical = 4.dp)) {
            Text(label, style = MaterialTheme.typography.labelSmall, color = ownwardColors.TextDim)
            Text(quote.text, style = MaterialTheme.typography.bodySmall, color = ownwardColors.TextDim,
                maxLines = 2, overflow = TextOverflow.Ellipsis)
        }
        if (onRemove != null) IconButton(enabled = !busy, onClick = onRemove) {
            Icon(Icons.Filled.Close, tr("取消引用", "Remove quote"), tint = ownwardColors.TextDim)
        }
    }
    if (expanded) AlertDialog(
        onDismissRequest = { expanded = false },
        title = { Text(label) },
        text = { Text(quote.text, Modifier.verticalScroll(rememberScrollState())) },
        confirmButton = { TextButton(onClick = { expanded = false }) { Text(tr("关闭", "Close")) } },
    )
}
