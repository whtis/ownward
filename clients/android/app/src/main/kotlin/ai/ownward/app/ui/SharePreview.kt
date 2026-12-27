package ai.ownward.app.ui

import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Paint
import android.graphics.Typeface
import android.text.StaticLayout
import android.text.TextPaint
import androidx.compose.foundation.Image
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import ai.ownward.app.ui.theme.ownwardColors
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

private fun ShareLine.who() = if (user) tr("我", "Me") else tr("助手", "Assistant")

// 沿用 web/src/share/render.ts 的 390pt 暖白便签。先量高再分配，长文请用户选段，不截断导出。
internal fun renderShare(lines: List<ShareLine>): Bitmap? {
    if (lines.isEmpty() || lines.sumOf { it.text.length.toLong() } > 12000) return null
    val body = TextPaint(Paint.ANTI_ALIAS_FLAG).apply { color = 0xff5f5044.toInt(); textSize = 30f }
    val title = TextPaint(Paint.ANTI_ALIAS_FLAG).apply {
        color = 0xff80613e.toInt(); textSize = 26f; typeface = Typeface.DEFAULT_BOLD
    }
    var height = 0
    val layouts = lines.map { line ->
        val text = StaticLayout.Builder.obtain(line.text, 0, line.text.length, body, 660)
            .setLineSpacing(12f, 1f).setIncludePad(true).build()
        height += text.height + 116
        if (height > 7600) return null
        line to text
    }
    val bitmap = Bitmap.createBitmap(780, height + 136, Bitmap.Config.ARGB_8888)
    val c = Canvas(bitmap)
    c.drawColor(0xfffffcf7.toInt())
    val frame = Paint().apply { color = 0xffe4dccf.toInt(); style = Paint.Style.STROKE; strokeWidth = 2f }
    for (d in listOf(16f, 23f)) c.drawRect(d, d, 780 - d, bitmap.height - d, frame)
    c.translate(60f, 48f)
    for ((line, text) in layouts) {
        c.drawText(line.who(), 0f, 32f, title)
        c.translate(0f, 52f)
        text.draw(c)
        c.translate(0f, text.height + 32f)
        c.drawLine(0f, 0f, 660f, 0f, frame)
        c.translate(0f, 32f)
    }
    title.typeface = Typeface.create(Typeface.SERIF, Typeface.BOLD)
    title.textSize = 32f
    c.drawText("Ownward", 0f, 24f, title)
    return bitmap
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun SharePreview(draft: ShareDraft, dismiss: () -> Unit) {
    val scope = rememberCoroutineScope()
    val context = LocalContext.current
    var picked by remember { mutableStateOf(setOf(draft.selected)) }
    var editing by remember { mutableStateOf(false) }
    val edits = remember { mutableStateMapOf<String, String>() }
    val codes = if (editing) emptySet() else edits.values.flatMapTo(mutableSetOf()) { shareCodes(it) }
    val selected = if (editing) emptyList() else draft.lines.filter { it.id in picked }.mapNotNull { line ->
        val text = if (line.id in edits || codes.isNotEmpty()) shareText(edits[line.id] ?: line.text, codes) else line.text
        line.copy(text = text).takeIf { text.isNotBlank() }
    }
    var image by remember(selected, editing) { mutableStateOf<Bitmap?>(null) }
    var failed by remember(selected, editing) { mutableStateOf(false) }
    var sending by remember { mutableStateOf(false) }
    var sendError by remember { mutableStateOf(false) }
    LaunchedEffect(selected, editing) {
        if (!editing && selected.isNotEmpty()) {
            delay(100)
            image = withContext(Dispatchers.Default) { renderShare(selected) }
            failed = image == null
        }
    }
    ModalBottomSheet(
        onDismissRequest = dismiss,
        sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true),
    ) {
        Column(Modifier.fillMaxWidth().fillMaxHeight(.92f).imePadding().padding(horizontal = 18.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                TextButton(onClick = dismiss) { Text(tr("取消", "Cancel")) }
                Spacer(Modifier.weight(1f))
                Text(if (editing) tr("选择消息", "Choose messages") else tr("分享预览", "Share preview"),
                    style = MaterialTheme.typography.titleMedium)
                Spacer(Modifier.weight(1f))
                TextButton(enabled = !sending, onClick = { editing = !editing }) {
                    Text(if (editing) tr("预览", "Preview") else tr("调整", "Edit"))
                }
            }
            Text(tr("图片仅在本机生成。已隐藏链接和常见凭据，分享前请检查正文。", "Created on device. Links and common secrets are hidden. Check the text before sharing."),
                color = ownwardColors.TextDim, style = MaterialTheme.typography.bodySmall, modifier = Modifier.padding(vertical = 10.dp))
            if (editing) {
                LazyColumn(
                    Modifier.weight(1f),
                    state = androidx.compose.foundation.lazy.rememberLazyListState(draft.lines.indexOfFirst { it.id == draft.selected }),
                ) {
                    items(draft.lines, key = { it.id }) { line ->
                        val checked = line.id in picked
                        val toggle = { on: Boolean -> picked = if (on) picked + line.id else picked - line.id }
                        Row(Modifier.fillMaxWidth().toggleable(checked, role = Role.Checkbox, onValueChange = toggle).padding(vertical = 12.dp),
                            verticalAlignment = Alignment.CenterVertically) {
                            Checkbox(checked, onCheckedChange = null)
                            Text(line.who(), Modifier.padding(horizontal = 12.dp), style = MaterialTheme.typography.labelMedium)
                            if (!checked) Text(edits[line.id] ?: line.text, maxLines = 2, overflow = TextOverflow.Ellipsis,
                                style = MaterialTheme.typography.bodySmall)
                        }
                        if (checked) OutlinedTextField(
                            value = edits[line.id] ?: line.text,
                            onValueChange = { edits[line.id] = it },
                            modifier = Modifier.fillMaxWidth().padding(bottom = 10.dp),
                            maxLines = 7,
                        )
                        HorizontalDivider()
                    }
                }
            } else {
                val preview = image
                Box(Modifier.weight(1f).fillMaxWidth().verticalScroll(rememberScrollState())) {
                    when {
                        selected.isEmpty() -> Text(tr("请点「调整」选择消息", "Tap Edit to select messages"))
                        failed -> Text(tr("图片过长，请点「调整」缩短正文或减少消息", "Image too long. Tap Edit to shorten the text or select fewer messages."))
                        preview != null -> Image(preview.asImageBitmap(), tr("分享图片预览", "Share image preview"),
                            Modifier.fillMaxWidth().aspectRatio(preview.width.toFloat() / preview.height))
                        else -> CircularProgressIndicator()
                    }
                }
                if (sendError) Text(tr("无法打开系统分享，请重试", "Could not open sharing. Try again."), color = ownwardColors.Danger)
                Button(
                    enabled = preview != null && !sending,
                    modifier = Modifier.fillMaxWidth().padding(vertical = 12.dp),
                    onClick = {
                        if (preview != null) scope.launch {
                            sending = true
                            sendError = false
                            try { shareCardImage(context, preview) }
                            catch (e: CancellationException) { throw e }
                            catch (_: Exception) { sendError = true }
                            finally { sending = false }
                        }
                    },
                ) { Text(tr("系统分享", "Share image")) }
            }
        }
    }
}
