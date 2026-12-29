package ai.ownward.app.ui

import ai.ownward.app.data.MessageQuote
import android.app.Activity
import android.content.Context
import android.content.ContextWrapper
import android.os.Build
import android.view.View
import android.view.inspector.WindowInspector
import android.widget.Toast
import androidx.annotation.RequiresApi
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.ContentCopy
import androidx.compose.material.icons.outlined.FormatQuote
import androidx.compose.material.icons.outlined.Share
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.layout.LayoutCoordinates
import androidx.compose.ui.layout.boundsInWindow
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LifecycleResumeEffect
import androidx.lifecycle.compose.LocalLifecycleOwner
import ai.ownward.app.ui.theme.ownwardColors
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

internal fun visibleShareLine(viewport: Rect, rows: List<Pair<ShareLine, Rect>>): ShareLine? =
    rows.mapNotNull { (line, body) ->
        val rect = viewport.intersect(body)
        if (rect.isEmpty) null else line to rect.height
    }.maxByOrNull { it.second }?.first

private class ChatActions(val preview: (ShareLine, String?) -> Unit) {
    fun open(line: ShareLine) = preview(line, null)
    // LazyColumn 会预排屏外行，不能只看是否在组合树里。
    val bodies = mutableMapOf<ShareLine, LayoutCoordinates>()
    var viewport: LayoutCoordinates? = null

    fun visible(): ShareLine? {
        val bounds = viewport?.takeIf { it.isAttached }?.boundsInWindow() ?: return null
        return visibleShareLine(bounds, bodies.mapNotNull { (line, coords) ->
            if (coords.isAttached) line to coords.boundsInWindow() else null
        })
    }
}

private val LocalChatActions = staticCompositionLocalOf<ChatActions?> { null }
private val LocalQuoteAction = compositionLocalOf<((MessageQuote, String) -> Unit)?> { null }

@Composable
internal fun ConversationSharing(
    session: String,
    candidates: () -> List<ShareLine>,
    insets: PaddingValues = PaddingValues(),
    modifier: Modifier = Modifier,
    listen: Boolean = true,
    onQuote: ((QuoteDraft) -> Unit)? = null,
    content: @Composable BoxScope.() -> Unit,
) = key(session) {
    val snapshot by rememberUpdatedState(candidates)
    val scope = rememberCoroutineScope()
    val context = LocalContext.current
    var draft by remember { mutableStateOf<ShareDraft?>(null) }
    var busy by remember { mutableStateOf(false) }
    val actions = remember {
        ChatActions { origin, selection ->
            if (draft == null && !busy) {
                busy = true
                val lines = snapshot()
                scope.launch {
                    try {
                        draft = withContext(Dispatchers.Default) { shareDraft(lines, origin, selection) }
                        if (draft == null) Toast.makeText(context, tr("消息已变化，请重新选择", "Message changed, try again"), Toast.LENGTH_SHORT).show()
                    } finally { busy = false }
                }
            }
        }
    }
    Box(modifier.fillMaxSize()) {
        Box(Modifier.fillMaxSize().padding(insets).onGloballyPositioned { actions.viewport = it })
        val pick: ((MessageQuote, String) -> Unit)? = if (onQuote == null) null else { source, text ->
            source.draft(session, text)?.let(onQuote)
        }
        CompositionLocalProvider(LocalChatActions provides actions, LocalQuoteAction provides pick) { content() }
    }
    if (Build.VERSION.SDK_INT >= 34 && listen && draft == null && !busy) {
        CaptureEffect { actions.visible()?.let(actions::open) }
    }
    draft?.let { SharePreview(it) { draft = null } }
}

private tailrec fun Context.activity(): Activity? = when (this) {
    is Activity -> this
    is ContextWrapper -> baseContext.activity()
    else -> null
}

@RequiresApi(34)
@Composable
private fun CaptureEffect(onCapture: () -> Unit) {
    val activity = LocalContext.current.activity() ?: return
    val owner = LocalLifecycleOwner.current
    val view = LocalView.current
    val current by rememberUpdatedState(onCapture)
    LifecycleResumeEffect(activity, view) {
        var active = true
        val callback = Activity.ScreenCaptureCallback {
            // ScreenshotUI 可先抢走焦点。只排除本应用的浮层（看图、菜单、弹窗等），不依赖焦点或延时。
            if (active && owner.lifecycle.currentState == Lifecycle.State.RESUMED && view.isShown &&
                WindowInspector.getGlobalWindowViews().none {
                    it !== view.rootView && it.isShown && it.windowVisibility == View.VISIBLE
                }
            ) current()
        }
        val registered = try {
            activity.registerScreenCaptureCallback(activity.mainExecutor, callback)
            true
        } catch (_: SecurityException) { false } catch (_: UnsupportedOperationException) { false }
        if (registered) {
            val prefs = activity.getSharedPreferences("conversation", Context.MODE_PRIVATE)
            if (!prefs.getBoolean("captureNotice", false)) {
                Toast.makeText(activity, tr("会话截屏可预览分享图，仅在本机生成", "Screenshots can preview a share card, created on device"), Toast.LENGTH_LONG).show()
                prefs.edit().putBoolean("captureNotice", true).apply()
            }
        }
        onPauseOrDispose {
            active = false
            if (registered) activity.unregisterScreenCaptureCallback(callback)
        }
    }
}

// 选字只包正文，链接、滚动和按钮各自处理自己的手势。整条复制保留 Markdown 原文。
@Composable
internal fun MessageBody(
    text: String,
    modifier: Modifier = Modifier,
    line: ShareLine? = null,
    capture: Boolean = true,
    source: MessageQuote? = null,
    sentQuote: MessageQuote? = null,
    content: @Composable () -> Unit,
) {
    val actions = LocalChatActions.current
    val quote = LocalQuoteAction.current
    val clipboard = LocalClipboardManager.current
    var copied by remember(text) { mutableStateOf(false) }
    LaunchedEffect(copied) { if (copied) { kotlinx.coroutines.delay(1500); copied = false } }
    val share = if (actions != null && line != null && text.isNotBlank()) line else null
    val bounds = if (capture && share != null && actions != null) {
        DisposableEffect(actions, share) { onDispose { actions.bodies.remove(share) } }
        Modifier.onGloballyPositioned { actions.bodies[share] = it }
    } else Modifier
    Column(modifier, horizontalAlignment = if (line?.user == true) Alignment.End else Alignment.Start) {
        // 引文预览位于选区与分享截图范围外，再次引用只会拿到本条正文。
        if (sentQuote != null) QuotePreview(sentQuote)
        val quoteEnabled = source != null && quote != null
        val shareEnabled = actions != null && share != null
        if (quoteEnabled || shareEnabled) key(source, share) {
            QuoteSelection(
                onQuote = if (quoteEnabled) { selected -> quote(source, selected) } else null,
                onShare = if (shareEnabled) { selected -> actions.preview(share, selected) } else null,
            ) {
                SelectionContainer(bounds, content)
            }
        } else SelectionContainer(bounds, content)
        if (text.isNotBlank()) {
            Row(horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                TextButton(
                    onClick = { clipboard.setText(AnnotatedString(text)); copied = true },
                    contentPadding = PaddingValues(horizontal = 6.dp),
                    colors = ButtonDefaults.textButtonColors(contentColor = ownwardColors.TextDim),
                ) {
                    Icon(Icons.Outlined.ContentCopy, tr("复制整条", "Copy message"), Modifier.size(15.dp))
                    Spacer(Modifier.width(4.dp))
                    Text(if (copied) tr("已复制", "Copied") else tr("复制", "Copy"), style = MaterialTheme.typography.labelSmall)
                }
                if (source != null && quote != null) {
                    TextButton(
                        onClick = { quote(source, source.text) },
                        contentPadding = PaddingValues(horizontal = 6.dp),
                        colors = ButtonDefaults.textButtonColors(contentColor = ownwardColors.TextDim),
                    ) {
                        Icon(Icons.Outlined.FormatQuote, null, Modifier.size(15.dp))
                        Spacer(Modifier.width(4.dp))
                        Text(tr("引用", "Quote"), style = MaterialTheme.typography.labelSmall)
                    }
                }
                if (share != null && actions != null) {
                    TextButton(
                        onClick = { actions.open(share) },
                        contentPadding = PaddingValues(horizontal = 6.dp),
                        colors = ButtonDefaults.textButtonColors(contentColor = ownwardColors.TextDim),
                    ) {
                        Icon(Icons.Outlined.Share, null, Modifier.size(15.dp))
                        Spacer(Modifier.width(4.dp))
                        Text(tr("分享", "Share"), style = MaterialTheme.typography.labelSmall)
                    }
                }
            }
        }
    }
}
