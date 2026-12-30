package ai.ownward.app.ui

import ai.ownward.app.data.HostInfoKind
import ai.ownward.app.data.HostInfoPage
import ai.ownward.app.data.OwnwardClient
import android.os.Build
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
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.util.concurrent.atomic.AtomicBoolean

internal object HostWebViewRuntime {
    private val warming = AtomicBoolean(false)
    @Volatile private var ready = false

    /**
     * 仅在主机开启共享页能力时按需触发：把系统 WebView APK、ClassLoader 与原生库装载移出主线程，
     * 降低低配设备首次打开共享页时的掉帧与卡顿风险；实验关闭时完全不触发。
     */
    fun prewarmAsync(scope: CoroutineScope) {
        if (ready || !warming.compareAndSet(false, true)) return
        scope.launch(Dispatchers.IO) {
            try {
                warmOnIo()
            } catch (_: Throwable) {
                // 预热异常由前台打开路径统一兜底
            } finally {
                warming.set(false)
            }
        }
    }

    suspend fun ensureReady(): Boolean = withContext(Dispatchers.IO) {
        warmOnIo()
    }

    private fun warmOnIo(): Boolean {
        if (WebView.getCurrentWebViewPackage() == null) return false
        if (!ready && Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            runCatching { WebView.getWebViewClassLoader() }
        }
        ready = true
        return true
    }
}

@Composable
internal fun HostInfoDialogButton(
    client: OwnwardClient,
    kind: HostInfoKind,
    provider: String?,
    buttonLabel: String,
    dialogTitle: String,
    tier: String? = null,
) {
    var open by remember(client, kind, provider, tier) { mutableStateOf(false) }
    TextButton(onClick = { open = true }) { Text(buttonLabel) }
    if (!open) return
    HostInfoDialog(
        client = client,
        kind = kind,
        provider = provider,
        tier = tier,
        title = dialogTitle,
        onDismiss = { open = false },
    )
}

@Composable
internal fun HostInfoDialog(
    client: OwnwardClient,
    kind: HostInfoKind,
    provider: String?,
    title: String,
    onDismiss: () -> Unit,
    tier: String? = null,
) {
    var page by remember(client, kind, provider, tier) { mutableStateOf<HostInfoPage?>(null) }
    var frameReady by remember(client, kind, provider, tier) { mutableStateOf(false) }
    var failed by remember(client, kind, provider, tier) { mutableStateOf(false) }
    val activityContext = LocalContext.current

    LaunchedEffect(client, kind, provider, tier) {
        try {
            // 先让 Dialog 首帧绘制出来，同时把网络取页与 WebView 后台预热并行在 IO 线程跑完。
            withFrameNanos { }
            val loaded = coroutineScope {
                val warm = async(Dispatchers.IO) { HostWebViewRuntime.ensureReady() }
                val fetched = client.hostInfoPage(kind, provider, UiLang.current == UiLang.EN, tier)
                check(warm.await())
                fetched
            }
            page = loaded
            frameReady = true
        } catch (e: Exception) {
            if (e is CancellationException) throw e
            failed = true
        }
    }

    Dialog(onDismissRequest = onDismiss, properties = DialogProperties(usePlatformDefaultWidth = false)) {
        Surface(Modifier.fillMaxSize()) {
            Column(Modifier.safeDrawingPadding().padding(horizontal = 12.dp)) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Text(title, modifier = Modifier.weight(1f), style = MaterialTheme.typography.titleMedium)
                    TextButton(onClick = onDismiss) { Text(tr("返回", "Back")) }
                }
                val loaded = page
                when {
                    failed -> Text(tr("详情页不可用，请返回原视图。", "Details unavailable. Return to the previous view."))
                    loaded == null || !frameReady -> Text(tr("正在读取详情…", "Loading details…"))
                    else -> AndroidView<View>(
                        modifier = Modifier.fillMaxSize().clipToBounds(),
                        factory = { context ->
                            val web = runCatching { WebView(activityContext) }.getOrElse {
                                failed = true
                                return@AndroidView View(context)
                            }
                            web.apply {
                                showReadOnlyInfo(loaded, onFailure = { failed = true })
                            }
                        },
                        onRelease = { (it as? WebView)?.destroy() },
                    )
                }
            }
        }
    }
}

private fun WebView.showReadOnlyInfo(page: HostInfoPage, onFailure: () -> Unit) {
    settings.apply {
        javaScriptEnabled = false
        domStorageEnabled = false
        allowFileAccess = false
        allowContentAccess = false
        blockNetworkLoads = true
        cacheMode = WebSettings.LOAD_NO_CACHE
        setSupportMultipleWindows(true)
        setGeolocationEnabled(false)
    }
    setOnLongClickListener { true }
    setDownloadListener { _, _, _, _, _ -> onFailure() }
    webViewClient = object : WebViewClient() {
        override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean = true

        override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? {
            if (request.isForMainFrame && request.url.scheme == "data") return null
            return WebResourceResponse("text/plain", "UTF-8", null)
        }

        override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
            onFailure()
            return true
        }
    }
    val html = """<!doctype html><meta charset="utf-8">
        <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; form-action 'none'; base-uri 'none'">
        <meta name="viewport" content="width=device-width, initial-scale=1">""" + page.html
    loadData(Base64.encodeToString(html.toByteArray(), Base64.NO_WRAP), "text/html", "base64")
}
