package ai.ownward.app.ui

import ai.ownward.app.data.DraftModelPage
import ai.ownward.app.data.OwnwardClient
import android.util.Base64
import android.view.View
import android.webkit.RenderProcessGoneDetail
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.runtime.withFrameNanos
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope

@Composable
internal fun DraftModelComparison(client: OwnwardClient, models: List<String>, onPick: (String) -> Unit) {
    var open by remember(client) { mutableStateOf(false) }
    val title = tr("对比模型", "Compare models")
    TextButton(onClick = { open = true }) { Text(title) }
    if (!open) return

    var page by remember { mutableStateOf<DraftModelPage?>(null) }
    var failed by remember { mutableStateOf(false) }
    val activityContext = LocalContext.current
    LaunchedEffect(client) {
        try {
            // 先提交 Dialog 首帧，再把 WebView 提供者预热与网络取页并行放到 IO 线程，避免低配冷机主线程卡顿。
            withFrameNanos { }
            page = coroutineScope {
                val warm = async(Dispatchers.IO) { HostWebViewRuntime.ensureReady() }
                val fetched = client.draftModelPage(models, UiLang.current == UiLang.EN)
                check(warm.await())
                fetched
            }
        } catch (e: Exception) {
            if (e is CancellationException) throw e
            failed = true
        }
    }
    Dialog(onDismissRequest = { open = false }, properties = DialogProperties(usePlatformDefaultWidth = false)) {
        Surface(Modifier.fillMaxSize()) {
            Column(Modifier.safeDrawingPadding().padding(horizontal = 12.dp)) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Text(title, modifier = Modifier.weight(1f), style = MaterialTheme.typography.titleMedium)
                    TextButton(onClick = { open = false }) { Text(tr("返回列表", "Back to list")) }
                }
                val loaded = page
                when {
                    failed -> Text(tr("对比页不可用，请返回原列表选择模型。", "Comparison unavailable. Choose a model from the original list."))
                    loaded == null -> Text(tr("正在读取模型…", "Loading models…"))
                    else -> AndroidView<View>(
                        modifier = Modifier.fillMaxSize().clipToBounds(),
                        factory = { context ->
                            // 使用宿主主题，防止 Dialog 默认深色主题覆盖系统配色。
                            val web = runCatching { WebView(activityContext) }.getOrElse {
                                failed = true
                                return@AndroidView View(context)
                            }
                            web.apply {
                                showComparison(loaded, onFailure = { failed = true }) { slug ->
                                    if (open && !failed && client.allowsDraftModelPage && slug in models) {
                                        open = false
                                        onPick(slug)
                                    } else failed = true
                                }
                            }
                        },
                        onRelease = { (it as? WebView)?.destroy() },
                    )
                }
            }
        }
    }
}

private fun WebView.showComparison(page: DraftModelPage, onFailure: () -> Unit, onPick: (String) -> Unit) {
    settings.apply {
        javaScriptEnabled = false
        domStorageEnabled = false
        allowFileAccess = false
        allowContentAccess = false
        blockNetworkLoads = true
        cacheMode = WebSettings.LOAD_NO_CACHE
        setSupportMultipleWindows(true) // 不安装 WebChromeClient，不让新窗替换主文档。
        setGeolocationEnabled(false)
    }
    setOnLongClickListener { true }
    setDownloadListener { _, _, _, _, _ -> onFailure() }
    webViewClient = object : WebViewClient() {
        override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
            val slug = page.pick(request.url.toString(), request.isForMainFrame, request.hasGesture())
            if (slug != null && !request.isRedirect && request.method == "GET") onPick(slug) else onFailure()
            return true
        }

        override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? {
            if (request.isForMainFrame && request.url.scheme == "data") return null
            return WebResourceResponse("text/plain", "UTF-8", null)
        }

        override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
            onFailure()
            return true
        }
    }
    // data 文档没有主机源，不共享工作台的会话和存储。
    val html = """<!doctype html><meta charset="utf-8">
        <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; form-action 'none'; base-uri 'none'">
        <meta name="viewport" content="width=device-width, initial-scale=1">""" + page.html
    loadData(Base64.encodeToString(html.toByteArray(), Base64.NO_WRAP), "text/html", "base64")
}
