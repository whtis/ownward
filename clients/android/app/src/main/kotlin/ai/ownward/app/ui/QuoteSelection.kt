package ai.ownward.app.ui

import android.view.ActionMode
import android.view.Menu
import android.view.MenuItem
import android.view.View
import androidx.compose.runtime.*
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.platform.ClipboardManager
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.platform.LocalTextToolbar
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.platform.TextToolbar
import androidx.compose.ui.platform.TextToolbarStatus
import androidx.compose.ui.text.AnnotatedString

// Compose 1.7 的 SelectionContainer 只在「复制」回调里提供选区正文。
// 仅在用户点「引用」或「分享所选」的这一次回调中接收正文，既不读取也不改写系统剪贴板。
internal class QuoteClipboard(private val system: ClipboardManager) : ClipboardManager by system {
    private var sink: ((String) -> Unit)? = null

    override fun setText(annotatedString: AnnotatedString) {
        val receive = sink
        if (receive == null) system.setText(annotatedString) else receive(annotatedString.text)
    }

    fun quote(copy: () -> Unit, receive: (String) -> Unit) {
        sink = receive
        try { copy() } finally { sink = null }
    }
}

@Composable
internal fun QuoteSelection(onQuote: ((String) -> Unit)?, onShare: ((String) -> Unit)?, content: @Composable () -> Unit) {
    val view = LocalView.current
    val system = LocalClipboardManager.current
    val receive by rememberUpdatedState(onQuote)
    val preview by rememberUpdatedState(onShare)
    val clipboard = remember(system) { QuoteClipboard(system) }
    val toolbar = remember(view, clipboard, onQuote != null, onShare != null) {
        QuoteToolbar(view, onQuote != null, onShare != null) { copy, share ->
            (if (share) preview else receive)?.let { clipboard.quote(copy, it) }
        }
    }
    DisposableEffect(toolbar) { onDispose { toolbar.hide() } }
    CompositionLocalProvider(LocalClipboardManager provides clipboard, LocalTextToolbar provides toolbar) { content() }
}

// 作用域仅为一条只读正文，保留系统浮栏的复制、全选与拖动调整。
private class QuoteToolbar(
    private val view: View,
    private val canQuote: Boolean,
    private val canShare: Boolean,
    private val capture: (() -> Unit, Boolean) -> Unit,
) : ActionMode.Callback2(), TextToolbar {
    private var mode: ActionMode? = null
    private var bounds: Rect = Rect.Zero
    private var copy: (() -> Unit)? = null
    private var selectAll: (() -> Unit)? = null
    override val status get() = if (mode == null) TextToolbarStatus.Hidden else TextToolbarStatus.Shown

    override fun showMenu(
        rect: Rect,
        onCopyRequested: (() -> Unit)?,
        onPasteRequested: (() -> Unit)?,
        onCutRequested: (() -> Unit)?,
        onSelectAllRequested: (() -> Unit)?,
    ) {
        bounds = rect
        copy = onCopyRequested
        selectAll = onSelectAllRequested
        val active = mode
        if (active == null) mode = view.startActionMode(this, ActionMode.TYPE_FLOATING)
        else {
            active.invalidate()
            active.invalidateContentRect()
        }
    }

    override fun hide() { mode?.finish() }

    override fun onGetContentRect(mode: ActionMode, view: View, outRect: android.graphics.Rect) {
        outRect.set(bounds.left.toInt(), bounds.top.toInt(), bounds.right.toInt(), bounds.bottom.toInt())
    }

    override fun onCreateActionMode(mode: ActionMode, menu: Menu): Boolean {
        menu.add(0, android.R.id.copy, 0, android.R.string.copy)
        menu.add(0, QUOTE, 1, tr("引用回复", "Quote reply"))
        menu.add(0, SHARE, 2, tr("分享所选", "Share selection"))
        menu.add(0, android.R.id.selectAll, 3, android.R.string.selectAll)
        return onPrepareActionMode(mode, menu)
    }

    override fun onPrepareActionMode(mode: ActionMode, menu: Menu): Boolean {
        menu.findItem(android.R.id.copy)?.isVisible = copy != null
        menu.findItem(QUOTE)?.isVisible = canQuote && copy != null
        menu.findItem(SHARE)?.isVisible = canShare && copy != null
        menu.findItem(android.R.id.selectAll)?.isVisible = selectAll != null
        return true
    }

    override fun onActionItemClicked(mode: ActionMode, item: MenuItem): Boolean {
        when (item.itemId) {
            android.R.id.copy -> copy?.invoke()
            QUOTE, SHARE -> copy?.let { capture(it, item.itemId == SHARE) }
            android.R.id.selectAll -> selectAll?.invoke()
            else -> return false
        }
        if (item.itemId != android.R.id.selectAll) mode.finish()
        return true
    }

    override fun onDestroyActionMode(mode: ActionMode) {
        if (mode === this.mode) this.mode = null
    }

    private companion object {
        const val QUOTE = 1
        const val SHARE = 2
    }
}
