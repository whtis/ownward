package ai.ownward.app.ui

import android.widget.Toast
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.gestures.waitForUpOrCancellation
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.semantics.CustomAccessibilityAction
import androidx.compose.ui.semantics.customActions
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextLayoutResult
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.IntrinsicSize
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.DisableSelection
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Check
import androidx.compose.material.icons.filled.ContentCopy
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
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
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import ai.ownward.app.ui.theme.ownwardColors
import kotlinx.coroutines.delay

// 对齐 web/app.js mdHtml() 的语法子集 + 表格。流式渲染时未闭合的代码围栏一路吃到结尾（有意为之）。

private sealed class MdBlock {
    data class Heading(val level: Int, val text: String) : MdBlock()
    data class Paragraph(val text: String) : MdBlock()
    data class Code(val lang: String, val text: String) : MdBlock()
    data class Quote(val lines: List<String>) : MdBlock()
    data class ListBlock(val items: List<String>, val ordered: Boolean) : MdBlock()
    data class Table(val header: List<String>, val rows: List<List<String>>) : MdBlock()
    object Rule : MdBlock()
}

/** `| a | b |` → ["a","b"] */
private fun tableCells(line: String): List<String> =
    line.trim().removePrefix("|").removeSuffix("|").split("|").map { it.trim() }

/** 表格分隔行：`|---|:--:|` 之类 */
private fun isTableRule(line: String): Boolean {
    val t = line.trim()
    return t.startsWith("|") && t.contains("---") && t.all { it in "|-: \t" }
}

private fun parseBlocks(src: String): List<MdBlock> {
    val blocks = mutableListOf<MdBlock>()
    val lines = src.lines()
    var i = 0
    val para = StringBuilder()
    fun flushPara() {
        if (para.isNotBlank()) blocks.add(MdBlock.Paragraph(para.toString().trim()))
        para.clear()
    }
    while (i < lines.size) {
        val line = lines[i]
        when {
            line.trimStart().startsWith("```") -> {
                flushPara()
                val lang = line.trimStart().removePrefix("```").trim()
                val code = StringBuilder()
                i++
                while (i < lines.size && !lines[i].trimStart().startsWith("```")) {
                    code.appendLine(lines[i]); i++
                }
                blocks.add(MdBlock.Code(lang, code.toString().trimEnd('\n')))
            }

            line.trim().startsWith("|") && i + 1 < lines.size && isTableRule(lines[i + 1]) -> {
                flushPara()
                val header = tableCells(line)
                i += 2
                val rows = mutableListOf<List<String>>()
                while (i < lines.size && lines[i].trim().startsWith("|")) {
                    rows.add(tableCells(lines[i])); i++
                }
                blocks.add(MdBlock.Table(header, rows)); continue
            }

            line.matches(Regex("^#{1,6}\\s+.*")) -> {
                flushPara()
                val level = line.takeWhile { it == '#' }.length
                blocks.add(MdBlock.Heading(level, line.dropWhile { it == '#' }.trim()))
            }

            line.matches(Regex("^(---+|\\*\\*\\*+)\\s*$")) -> {
                flushPara(); blocks.add(MdBlock.Rule)
            }

            line.startsWith("> ") || line == ">" -> {
                flushPara()
                val quote = mutableListOf<String>()
                while (i < lines.size && (lines[i].startsWith("> ") || lines[i] == ">")) {
                    quote.add(lines[i].removePrefix(">").removePrefix(" ")); i++
                }
                blocks.add(MdBlock.Quote(quote)); continue
            }

            line.matches(Regex("^\\s*[-*]\\s+.*")) -> {
                flushPara()
                val items = mutableListOf<String>()
                while (i < lines.size && lines[i].matches(Regex("^\\s*[-*]\\s+.*"))) {
                    items.add(lines[i].replaceFirst(Regex("^\\s*[-*]\\s+"), "")); i++
                }
                blocks.add(MdBlock.ListBlock(items, ordered = false)); continue
            }

            line.matches(Regex("^\\s*\\d+[.)]\\s+.*")) -> {
                flushPara()
                val items = mutableListOf<String>()
                while (i < lines.size && lines[i].matches(Regex("^\\s*\\d+[.)]\\s+.*"))) {
                    items.add(lines[i].replaceFirst(Regex("^\\s*\\d+[.)]\\s+"), "")); i++
                }
                blocks.add(MdBlock.ListBlock(items, ordered = true)); continue
            }

            line.isBlank() -> flushPara()

            else -> {
                if (para.isNotEmpty()) para.append('\n')
                para.append(line)
            }
        }
        i++
    }
    flushPara()
    return blocks
}

// 只解析一层强调内的链接；代码始终是字面量。URL 不经 decode/encode，保留 query、+ 和 #code。
internal val LocalLibraryBase = androidx.compose.runtime.staticCompositionLocalOf { "" }
private const val TARGET = """(?:https?://|/share/|/library(?=[/?#]))(?:[^\s()<>]++|\([^\s()<>]*\))++"""
private val rich = Regex("""\*\*(.+?)\*\*|\*(.+?)\*|`([^`]+)`|\[([^\[\]\n]+)\]\(($TARGET)\)|(https?://[^\s<>`\uFF0C\u3002\uFF01\uFF1F\uFF1B\u3001\uFF09]+)""", RegexOption.IGNORE_CASE)

internal fun inline(
    text: String,
    codeBg: androidx.compose.ui.graphics.Color,
    linkColor: androidx.compose.ui.graphics.Color,
    base: String = "",
    plain: Boolean = false,
): AnnotatedString = buildAnnotatedString {
    fun addLink(label: String, target: String) {
        val url = libraryUrl(target, base)
        val strong = label.startsWith("**") && label.endsWith("**") && label.length > 4
        val style = SpanStyle(color = linkColor, textDecoration = TextDecoration.Underline,
            fontWeight = if (strong) FontWeight.Bold else null)
        val start = length
        withStyle(style) { append(if (strong) label.drop(2).dropLast(2) else label) }
        addStringAnnotation("url", url, start, length)
    }
    fun parse(value: String, nested: Boolean) {
        var cursor = 0
        for (m in rich.findAll(value)) {
            append(value.substring(cursor, m.range.first))
            val g = m.groupValues
            when {
                g[4].isNotEmpty() -> if (g[5].startsWith('/') && base.isEmpty()) append(m.value) else addLink(g[4], g[5])
                g[6].isNotEmpty() -> {
                    var url = g[6].trimEnd('.', ',', ';', '!', ']', '}', '"')
                    if (url.endsWith(')') && url.count { it == ')' } > url.count { it == '(' }) url = url.dropLast(1)
                    addLink(url, url)
                    append(g[6].drop(url.length))
                }
                g[3].isNotEmpty() -> withStyle(SpanStyle(fontFamily = FontFamily.Monospace, background = codeBg, fontSize = 13.sp)) {
                    append(if (plain) m.value else g[3])
                }
                nested || (plain && !m.value.contains("](") && !m.value.contains("://")) -> append(m.value)
                else -> {
                    val bold = g[1].isNotEmpty()
                    withStyle(if (bold) SpanStyle(fontWeight = FontWeight.Bold) else SpanStyle(fontStyle = FontStyle.Italic)) {
                        parse(if (bold) g[1] else g[2], true)
                    }
                }
            }
            cursor = m.range.last + 1
        }
        append(value.substring(cursor))
    }
    parse(text, false)
}

@Composable
internal fun rememberInline(
    text: String,
    codeBg: androidx.compose.ui.graphics.Color = ownwardColors.Surface3,
    linkColor: androidx.compose.ui.graphics.Color = MaterialTheme.colorScheme.primary,
    plain: Boolean = false,
): AnnotatedString {
    val base = LocalLibraryBase.current
    return remember(text, codeBg, linkColor, base, plain) { inline(text, codeBg, linkColor, base, plain) }
}

// Compose 当前版本的 LinkAnnotation 会吞掉长按并在松手时打开浏览器。
// 不消费 down，让 SelectionContainer 和滚动容器优先；只响应字形范围内的短按。
@Composable
internal fun InlineText(
    text: AnnotatedString,
    style: TextStyle,
    modifier: Modifier = Modifier,
    color: Color = Color.Unspecified,
    fontWeight: FontWeight? = null,
    maxLines: Int = Int.MAX_VALUE,
    overflow: TextOverflow = TextOverflow.Clip,
) {
    val links = remember(text) { text.getStringAnnotations("url", 0, text.length) }
    if (links.isEmpty()) {
        Text(text, modifier, color = color, style = style, fontWeight = fontWeight, maxLines = maxLines, overflow = overflow)
        return
    }
    val handler = LocalUriHandler.current
    val context = LocalContext.current
    val layout = remember(text) { mutableStateOf<TextLayoutResult?>(null) }
    fun open(url: String): Boolean = try {
        handler.openUri(url)
        true
    } catch (_: IllegalArgumentException) {
        Toast.makeText(context, tr("无法打开链接", "Could not open link"), Toast.LENGTH_SHORT).show()
        false
    }

    Text(text, style = style, color = color, fontWeight = fontWeight, maxLines = maxLines, overflow = overflow,
        onTextLayout = { layout.value = it },
        modifier = modifier.semantics {
            customActions = links.map { link ->
                val title = text.text.substring(link.start, link.end)
                CustomAccessibilityAction(tr("打开 $title", "Open $title")) { open(link.item) }
            }
        }.pointerInput(text, handler) {
            awaitEachGesture {
                val down = awaitFirstDown(requireUnconsumed = false)
                val up = waitForUpOrCancellation() ?: return@awaitEachGesture
                if (up.uptimeMillis - down.uptimeMillis >= viewConfiguration.longPressTimeoutMillis ||
                    (up.position - down.position).getDistance() > viewConfiguration.touchSlop) return@awaitEachGesture
                val result = layout.value ?: return@awaitEachGesture
                // getOffsetForPosition 给的是最近的插入点，字形右半边会返回下一个 offset。
                val offset = result.getOffsetForPosition(up.position)
                val index = (offset downTo offset - 1).firstOrNull {
                    it in text.indices && result.getBoundingBox(it).contains(up.position)
                } ?: return@awaitEachGesture
                val link = links.firstOrNull { index in it.start until it.end } ?: return@awaitEachGesture
                up.consume()
                open(link.item)
            }
        })
}

@Composable
fun MarkdownText(text: String, modifier: Modifier = Modifier) {
    val blocks = remember(text) { parseBlocks(text) }
    val codeBg = ownwardColors.Surface3
    val linkColor = MaterialTheme.colorScheme.primary
    Column(modifier = modifier) {
        blocks.forEachIndexed { idx, block ->
            if (idx > 0) {
                // 间距分级：标题前 16 拉开小节，标题后 6 贴住正文，其余 10
                val prev = blocks[idx - 1]
                Spacer(
                    Modifier.height(
                        when {
                            block is MdBlock.Heading -> 16.dp
                            prev is MdBlock.Heading -> 6.dp
                            else -> 10.dp
                        }
                    )
                )
            }
            when (block) {
                is MdBlock.Heading -> InlineText(
                    rememberInline(block.text, codeBg, linkColor),
                    style = when (block.level) {
                        1 -> MaterialTheme.typography.titleLarge
                        2 -> MaterialTheme.typography.titleMedium
                        else -> MaterialTheme.typography.titleSmall
                    },
                )

                is MdBlock.Paragraph -> InlineText(
                    rememberInline(block.text, codeBg, linkColor),
                    style = MaterialTheme.typography.bodyLarge,
                )

                is MdBlock.Code -> CodeBlock(block.lang, block.text)

                is MdBlock.Quote -> Row(Modifier.height(IntrinsicSize.Min).padding(vertical = 2.dp)) {
                    Box(
                        Modifier
                            .width(3.dp)
                            .fillMaxHeight()
                            .background(MaterialTheme.colorScheme.outline)
                    )
                    InlineText(
                        rememberInline(block.lines.joinToString("\n"), codeBg, linkColor),
                        style = MaterialTheme.typography.bodyLarge,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                        modifier = Modifier.padding(start = 10.dp),
                    )
                }

                is MdBlock.ListBlock -> Column {
                    block.items.forEachIndexed { n, item ->
                        Row(Modifier.padding(top = if (n > 0) 4.dp else 0.dp)) {
                            // 排版生成的项目符号不属于正文，避免送回无法匹配的选区。
                            DisableSelection {
                                Text(
                                    if (block.ordered) "${n + 1}. " else "•  ",
                                    style = MaterialTheme.typography.bodyLarge,
                                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                                )
                            }
                            InlineText(
                                rememberInline(item, codeBg, linkColor),
                                style = MaterialTheme.typography.bodyLarge,
                            )
                        }
                    }
                }

                is MdBlock.Table -> MdTable(block, codeBg, linkColor)

                MdBlock.Rule -> Box(
                    Modifier
                        .fillMaxWidth()
                        .padding(vertical = 4.dp)
                        .height(1.dp)
                        .background(MaterialTheme.colorScheme.outlineVariant)
                )
            }
        }
    }
}

/** 代码块：语言 header + 一键复制，等宽 13/19，横向滚动 */
@Composable
private fun CodeBlock(lang: String, code: String) {
    val clipboard = LocalClipboardManager.current
    var copied by remember { mutableStateOf(false) }
    LaunchedEffect(copied) {
        if (copied) {
            delay(1500)
            copied = false
        }
    }
    Column(
        Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(12.dp))
            .background(ownwardColors.Surface1)
    ) {
        Row(
            Modifier
                .fillMaxWidth()
                .height(32.dp)
                .background(ownwardColors.Surface3)
                .padding(start = 12.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            DisableSelection {
                Text(
                    lang.ifBlank { "code" },
                    fontSize = 12.sp,
                    fontFamily = FontFamily.Monospace,
                    color = ownwardColors.TextDim,
                )
            }
            Spacer(Modifier.weight(1f))
            IconButton(
                onClick = {
                    clipboard.setText(AnnotatedString(code))
                    copied = true
                },
                modifier = Modifier.size(32.dp),
            ) {
                Icon(
                    if (copied) Icons.Filled.Check else Icons.Filled.ContentCopy,
                    tr("复制代码", "Copy code"),
                    tint = if (copied) ownwardColors.Success else ownwardColors.TextDim,
                    modifier = Modifier.size(14.dp),
                )
            }
        }
        Text(
            code,
            fontFamily = FontFamily.Monospace,
            fontSize = 13.sp,
            lineHeight = 19.sp,
            modifier = Modifier
                .fillMaxWidth()
                .horizontalScroll(rememberScrollState())
                .padding(12.dp),
        )
    }
}

/** 表格：≤3 列等分铺满；≥4 列支持横向滚动并给足最小列宽，避免手机窄屏挤成单字竖条 */
@Composable
private fun MdTable(
    table: MdBlock.Table,
    codeBg: androidx.compose.ui.graphics.Color,
    linkColor: androidx.compose.ui.graphics.Color,
) {
    val cols = maxOf(table.header.size, table.rows.maxOfOrNull { it.size } ?: 0)
    if (cols == 0) return
    val wide = cols >= 4
    val colWidth = 120.dp
    val shape = RoundedCornerShape(10.dp)
    val content: @Composable () -> Unit = {
        Column(if (wide) Modifier else Modifier.fillMaxWidth()) {
            Row(
                (if (wide) Modifier else Modifier.fillMaxWidth())
                    .background(ownwardColors.Surface2)
                    .padding(horizontal = 10.dp, vertical = 8.dp)
            ) {
                (0 until cols).forEach { c ->
                    InlineText(
                        rememberInline(table.header.getOrElse(c) { "" }, codeBg, linkColor),
                        style = MaterialTheme.typography.bodySmall,
                        fontWeight = FontWeight.Medium,
                        modifier = (if (wide) Modifier.width(colWidth) else Modifier.weight(1f)).padding(end = 6.dp),
                    )
                }
            }
            table.rows.forEach { r ->
                Box((if (wide) Modifier.width(colWidth * cols + 20.dp) else Modifier.fillMaxWidth()).height(1.dp).background(ownwardColors.OutlineFaint))
                Row((if (wide) Modifier else Modifier.fillMaxWidth()).padding(horizontal = 10.dp, vertical = 8.dp)) {
                    (0 until cols).forEach { c ->
                        InlineText(
                            rememberInline(r.getOrElse(c) { "" }, codeBg, linkColor),
                            style = MaterialTheme.typography.bodySmall,
                            modifier = (if (wide) Modifier.width(colWidth) else Modifier.weight(1f)).padding(end = 6.dp),
                        )
                    }
                }
            }
        }
    }
    Box(
        Modifier
            .fillMaxWidth()
            .clip(shape)
            .border(1.dp, ownwardColors.OutlineFaint, shape)
            .then(if (wide) Modifier.horizontalScroll(rememberScrollState()) else Modifier)
    ) {
        content()
    }
}
