package ai.ownward.app.ui

import ai.ownward.app.BuildConfig
import ai.ownward.app.data.OwnwardClient
import ai.ownward.app.data.ServerConfig
import ai.ownward.app.data.UnifiedExitTarget
import ai.ownward.app.data.UnifiedHandshakeSession
import ai.ownward.app.data.UnifiedNavDecision
import ai.ownward.app.data.UnifiedNextLogic
import ai.ownward.app.ui.theme.ownwardColors
import android.annotation.SuppressLint
import android.app.Activity
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.os.Message
import android.provider.MediaStore
import android.util.Base64
import android.view.View
import android.view.ViewGroup
import android.webkit.CookieManager
import android.webkit.JavascriptInterface
import android.webkit.RenderProcessGoneDetail
import android.webkit.URLUtil
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.activity.compose.BackHandler
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.runtime.withFrameNanos
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.core.content.FileProvider
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withContext
import okhttp3.OkHttpClient
import okhttp3.Request
import org.json.JSONObject
import java.io.File
import java.util.concurrent.TimeUnit
import kotlin.coroutines.resume

private object WebViewCookieIsolation {
    @Volatile
    private var activeIdentity: String = ""

    suspend fun syncSessionCookies(profileId: String, handshake: UnifiedHandshakeSession) {
        val cm = CookieManager.getInstance()
        val nextIdentity = "$profileId|${handshake.origin}"
        withContext(Dispatchers.Main) {
            cm.setAcceptCookie(true)
            if (activeIdentity != nextIdentity) {
                suspendCancellableCoroutine { cont ->
                    cm.removeAllCookies { if (cont.isActive) cont.resume(Unit) }
                }
                activeIdentity = nextIdentity
            }
            for (cookie in handshake.setCookies) {
                cm.setCookie(handshake.origin, cookie)
            }
        }
        withContext(Dispatchers.IO) {
            cm.flush()
        }
    }
}

private fun sanitizeDownloadName(raw: String?): String {
    val cleaned = raw.orEmpty()
        .replace('/', '_')
        .replace('\\', '_')
        .trim()
    return cleaned.ifEmpty { "ownward-export" }
}

private fun shareExportedFile(context: Context, file: File, mimeType: String) {
    val uri = FileProvider.getUriForFile(context, "${context.packageName}.fileprovider", file)
    val sendIntent = Intent(Intent.ACTION_SEND).apply {
        type = mimeType.ifBlank { "application/octet-stream" }
        putExtra(Intent.EXTRA_STREAM, uri)
        addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
    }
    val chooser = Intent.createChooser(sendIntent, file.name).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
    runCatching { context.startActivity(chooser) }
}

private class OwnwardAndroidJsBridge(
    private val appContext: Context,
    private val onReadyOnMain: () -> Unit,
) {
    private val mainHandler = Handler(Looper.getMainLooper())

    @JavascriptInterface
    fun onNextReady() {
        mainHandler.post(onReadyOnMain)
    }

    @JavascriptInterface
    fun saveExport(name: String?, mime: String?, body: String?, isBase64: Boolean): Boolean {
        return runCatching {
            val bytes = if (isBase64) {
                Base64.decode(body.orEmpty(), Base64.DEFAULT)
            } else {
                body.orEmpty().toByteArray(Charsets.UTF_8)
            }
            val dir = File(appContext.cacheDir, "next_downloads").apply { mkdirs() }
            val dst = File(dir, sanitizeDownloadName(name))
            dst.writeBytes(bytes)
            mainHandler.post {
                shareExportedFile(appContext, dst, mime?.takeIf { it.isNotBlank() } ?: "application/octet-stream")
            }
            true
        }.getOrDefault(false)
    }
}

private val downloadHttpClient: OkHttpClient by lazy {
    OkHttpClient.Builder()
        .followRedirects(false)
        .followSslRedirects(false)
        .connectTimeout(15, TimeUnit.SECONDS)
        .readTimeout(60, TimeUnit.SECONDS)
        .build()
}

@SuppressLint("SetJavaScriptEnabled")
@Composable
fun UnifiedNextScreen(
    client: OwnwardClient,
    config: ServerConfig,
    pendingWebPath: String? = null,
    onConsumedPendingWebPath: () -> Unit = {},
    onExitToLegacy: (UnifiedExitTarget) -> Unit,
) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    var handshake by remember(config) { mutableStateOf<UnifiedHandshakeSession?>(null) }
    var errorMessage by remember(config) { mutableStateOf<String?>(null) }
    var reloadSeq by remember { mutableIntStateOf(0) }
    var webViewRef by remember { mutableStateOf<WebView?>(null) }
    var canGoBack by remember { mutableStateOf(false) }
    var isWebReady by remember(config, reloadSeq) { mutableStateOf(false) }

    // 支持 WebView 内 <input type="file" multiple>、acceptTypes 过滤、相机拍摄及返回 URI 安全校验
    var pendingFileCallback by remember { mutableStateOf<ValueCallback<Array<Uri>>?>(null) }
    var pendingAllowedMimes by remember { mutableStateOf<List<String>>(listOf("*/*")) }
    var pendingCameraUri by remember { mutableStateOf<Uri?>(null) }
    var pendingCameraFile by remember { mutableStateOf<File?>(null) }

    val fileChooserLauncher = rememberLauncherForActivityResult(
        contract = ActivityResultContracts.StartActivityForResult(),
    ) { result ->
        val cb = pendingFileCallback
        val allowedMimes = pendingAllowedMimes
        val cameraUri = pendingCameraUri
        val cameraFile = pendingCameraFile
        pendingFileCallback = null
        pendingCameraUri = null
        pendingCameraFile = null
        if (cb == null) return@rememberLauncherForActivityResult
        if (result.resultCode != Activity.RESULT_OK) {
            cameraFile?.delete()
            cb.onReceiveValue(null)
            return@rememberLauncherForActivityResult
        }
        val data = result.data
        val clip = data?.clipData
        val candidateList = when {
            clip != null && clip.itemCount > 0 -> List(minOf(clip.itemCount, 24)) { i -> clip.getItemAt(i).uri }
            data?.data != null -> listOf(data.data!!)
            cameraUri != null && cameraFile != null && cameraFile.exists() && cameraFile.length() > 0L -> listOf(cameraUri)
            else -> WebChromeClient.FileChooserParams.parseResult(result.resultCode, data)?.take(24) ?: emptyList()
        }
        val appDataDir = context.applicationInfo?.dataDir
        val Resolver = context.contentResolver
        val safeUris = candidateList.filter { uri ->
            if (cameraUri != null && uri == cameraUri) {
                cameraFile != null && cameraFile.exists() && cameraFile.length() > 0L
            } else {
                UnifiedNextLogic.isAllowedChosenUriSchemeAndPath(
                    scheme = uri.scheme,
                    uriPath = uri.path,
                    appDataDir = appDataDir,
                    allowedCapturePath = cameraUri?.path,
                ) && UnifiedNextLogic.mimeMatchesAllowed(Resolver.getType(uri), allowedMimes) &&
                    runCatching { Resolver.openAssetFileDescriptor(uri, "r")?.use { true } == true }.getOrDefault(false)
            }
        }
        if (safeUris.isEmpty()) {
            cameraFile?.delete()
            cb.onReceiveValue(null)
        } else {
            cb.onReceiveValue(safeUris.toTypedArray())
        }
    }

    DisposableEffect(Unit) {
        onDispose {
            pendingFileCallback?.onReceiveValue(null)
            pendingFileCallback = null
            pendingCameraFile?.delete()
            pendingCameraFile = null
            pendingCameraUri = null
        }
    }

    BackHandler(enabled = errorMessage == null && handshake != null && (isWebReady || canGoBack)) {
        val w = webViewRef
        if (w == null) return@BackHandler
        if (isWebReady) {
            w.evaluateJavascript("(function(){try{return (window.__ownwardEscBack&&window.__ownwardEscBack())?'1':'0'}catch(e){return '0'}})()") { res ->
                if (res != "\"1\"" && w.canGoBack()) {
                    w.goBack()
                }
            }
        } else if (w.canGoBack()) {
            w.goBack()
        }
    }

    LaunchedEffect(isWebReady, pendingWebPath) {
        val w = webViewRef
        val p = pendingWebPath
        if (isWebReady && w != null && !p.isNullOrBlank()) {
            onConsumedPendingWebPath()
            val lit = JSONObject.quote(p)
            w.evaluateJavascript("window.__ownwardNavigate && window.__ownwardNavigate($lit)", null)
        }
    }

    LaunchedEffect(handshake, reloadSeq) {
        if (handshake == null) return@LaunchedEffect
        delay(15_000L)
        if (!isWebReady && errorMessage == null) {
            errorMessage = tr(
                "新版工作台首屏加载超时，请重试或切回旧原生版",
                "Unified workbench timed out loading. Retry or switch back to native UI.",
            )
        }
    }

    LaunchedEffect(config, reloadSeq) {
        errorMessage = null
        handshake = null
        isWebReady = false
        try {
            withFrameNanos { }
            val loaded = coroutineScope {
                val warm = async(Dispatchers.IO) { HostWebViewRuntime.ensureReady() }
                val hs = client.authenticateUnifiedNext(UiLang.current == UiLang.EN)
                check(warm.await()) { tr("系统 WebView 组件不可用", "System WebView unavailable") }
                hs
            }
            WebViewCookieIsolation.syncSessionCookies(config.profileId, loaded)
            handshake = loaded
        } catch (e: Exception) {
            if (e is CancellationException) throw e
            errorMessage = e.message ?: tr("无法连接新版统一工作台", "Could not connect to Unified Workbench")
        }
    }

    val openExternal: (String) -> Unit = { url ->
        runCatching {
            context.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url)).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        }
    }

    Surface(modifier = Modifier.fillMaxSize(), color = MaterialTheme.colorScheme.background) {
        when {
            errorMessage != null -> {
                Column(
                    modifier = Modifier.fillMaxSize().safeDrawingPadding().padding(horizontal = 28.dp),
                    verticalArrangement = Arrangement.Center,
                    horizontalAlignment = Alignment.CenterHorizontally,
                ) {
                    Text(
                        tr("无法打开新版统一工作台", "Could Not Open Unified Workbench"),
                        style = MaterialTheme.typography.titleMedium,
                        color = ownwardColors.Text,
                    )
                    Spacer(Modifier.height(8.dp))
                    Text(
                        errorMessage.orEmpty(),
                        style = MaterialTheme.typography.bodyMedium,
                        color = ownwardColors.TextSecondary,
                        textAlign = TextAlign.Center,
                    )
                    Spacer(Modifier.height(20.dp))
                    Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                        OutlinedButton(onClick = { reloadSeq += 1 }) {
                            Text(tr("重试连接", "Retry"))
                        }
                        Button(onClick = { onExitToLegacy(UnifiedExitTarget(tab = "more")) }) {
                            Text(tr("切回旧原生版", "Switch to Legacy Native"))
                        }
                    }
                }
            }

            handshake == null -> {
                Column(
                    modifier = Modifier.fillMaxSize().safeDrawingPadding(),
                    verticalArrangement = Arrangement.Center,
                    horizontalAlignment = Alignment.CenterHorizontally,
                ) {
                    CircularProgressIndicator()
                    Spacer(Modifier.height(14.dp))
                    Text(
                        tr("正在连接新版统一工作台…", "Connecting to Unified Workbench…"),
                        style = MaterialTheme.typography.bodyMedium,
                        color = ownwardColors.TextSecondary,
                    )
                    Spacer(Modifier.height(8.dp))
                    TextButton(onClick = { onExitToLegacy(UnifiedExitTarget(tab = "more")) }) {
                        Text(tr("返回旧原生版", "Back to Native UI"))
                    }
                }
            }

            else -> {
                val activeHandshake = handshake!!
                Box(Modifier.fillMaxSize().safeDrawingPadding()) {
                    AndroidView<View>(
                        modifier = Modifier.fillMaxSize(),
                        factory = { ctx ->
                            val web = runCatching { WebView(ctx) }.getOrElse {
                                errorMessage = tr("无法初始化系统 WebView", "Failed to initialize WebView")
                                return@AndroidView View(ctx)
                            }
                            web.layoutParams = ViewGroup.LayoutParams(
                                ViewGroup.LayoutParams.MATCH_PARENT,
                                ViewGroup.LayoutParams.MATCH_PARENT,
                            )
                            CookieManager.getInstance().setAcceptThirdPartyCookies(web, false)
                            web.settings.apply {
                                javaScriptEnabled = true
                                domStorageEnabled = true
                                allowFileAccess = false
                                allowContentAccess = true
                                mediaPlaybackRequiresUserGesture = false
                                setSupportMultipleWindows(true)
                                cacheMode = WebSettings.LOAD_DEFAULT
                                userAgentString = "$userAgentString OwnwardAndroid/${BuildConfig.VERSION_NAME}"
                            }
                            web.addJavascriptInterface(
                                OwnwardAndroidJsBridge(ctx.applicationContext) { isWebReady = true },
                                "OwnwardAndroidBridge",
                            )
                            web.setDownloadListener { url, userAgent, contentDisposition, mimetype, _ ->
                                if (!UnifiedNextLogic.sameOrigin(url, activeHandshake.origin)) {
                                    openExternal(url)
                                    return@setDownloadListener
                                }
                                val cookieHeader = CookieManager.getInstance().getCookie(url).orEmpty()
                                val guessedName = sanitizeDownloadName(URLUtil.guessFileName(url, contentDisposition, mimetype))
                                scope.launch(Dispatchers.IO) {
                                    runCatching {
                                        val rb = Request.Builder().url(url)
                                        if (cookieHeader.isNotBlank()) rb.header("Cookie", cookieHeader)
                                        if (!userAgent.isNullOrBlank()) rb.header("User-Agent", userAgent)
                                        downloadHttpClient.newCall(rb.build()).execute().use { resp ->
                                            if (!resp.isSuccessful) throw IllegalStateException("HTTP ${resp.code}")
                                            val dir = File(ctx.cacheDir, "next_downloads").apply { mkdirs() }
                                            val dst = File(dir, guessedName)
                                            resp.body?.byteStream()?.use { input ->
                                                dst.outputStream().use { out -> input.copyTo(out) }
                                            } ?: throw IllegalStateException("Empty body")
                                            withContext(Dispatchers.Main) {
                                                shareExportedFile(ctx, dst, mimetype?.takeIf { it.isNotBlank() } ?: "application/octet-stream")
                                            }
                                        }
                                    }
                                }
                            }
                            web.webViewClient = object : WebViewClient() {
                                override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                                    val target = request.url?.toString().orEmpty()
                                    val isMain = request.isForMainFrame
                                    return when (val dec = UnifiedNextLogic.classifyNavigation(target, activeHandshake.origin, isMainFrame = isMain)) {
                                        is UnifiedNavDecision.ExitToLegacy -> {
                                            onExitToLegacy(dec.target)
                                            true
                                        }
                                        UnifiedNavDecision.AllowInWebView -> false
                                        is UnifiedNavDecision.OpenExternal -> {
                                            if (isMain || request.hasGesture()) {
                                                openExternal(dec.url)
                                            }
                                            true
                                        }
                                        UnifiedNavDecision.Cancel -> true
                                    }
                                }

                                override fun doUpdateVisitedHistory(view: WebView, url: String?, isReload: Boolean) {
                                    canGoBack = view.canGoBack()
                                }

                                override fun onReceivedHttpError(
                                    view: WebView,
                                    request: WebResourceRequest,
                                    errorResponse: WebResourceResponse,
                                ) {
                                    if (request.isForMainFrame && errorResponse.statusCode >= 400) {
                                        errorMessage = tr(
                                            "加载新版工作台失败（HTTP ${errorResponse.statusCode}），请重试或切回旧原生版",
                                            "Unified workbench returned HTTP ${errorResponse.statusCode}. Retry or switch back to native UI.",
                                        )
                                    }
                                }

                                override fun onReceivedError(
                                    view: WebView,
                                    request: WebResourceRequest,
                                    error: WebResourceError,
                                ) {
                                    if (request.isForMainFrame) {
                                        errorMessage = error.description?.toString()
                                            ?: tr("页面加载失败，请检查网络连接", "Failed to load page. Check network connection.")
                                    }
                                }

                                override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
                                    webViewRef = null
                                    view.destroy()
                                    errorMessage = tr("页面渲染进程已退出，请点重试恢复", "WebView renderer exited. Tap Retry to reload.")
                                    return true
                                }
                            }
                            web.webChromeClient = object : WebChromeClient() {
                                override fun onShowFileChooser(
                                    webView: WebView,
                                    filePathCallback: ValueCallback<Array<Uri>>,
                                    fileChooserParams: FileChooserParams,
                                ): Boolean {
                                    pendingFileCallback?.onReceiveValue(null)
                                    pendingCameraFile?.delete()
                                    pendingFileCallback = filePathCallback
                                    val mimes = UnifiedNextLogic.normalizeAllowedMimeTypes(fileChooserParams.acceptTypes)
                                    pendingAllowedMimes = mimes
                                    pendingCameraUri = null
                                    pendingCameraFile = null

                                    val contentIntent = runCatching {
                                        Intent(Intent.ACTION_GET_CONTENT).apply {
                                            addCategory(Intent.CATEGORY_OPENABLE)
                                            if (mimes.size == 1) {
                                                type = mimes[0]
                                            } else {
                                                type = "*/*"
                                                putExtra(Intent.EXTRA_MIME_TYPES, mimes.toTypedArray())
                                            }
                                            putExtra(
                                                Intent.EXTRA_ALLOW_MULTIPLE,
                                                fileChooserParams.mode == FileChooserParams.MODE_OPEN_MULTIPLE,
                                            )
                                        }
                                    }.getOrElse {
                                        pendingFileCallback = null
                                        return false
                                    }

                                    var captureIntent: Intent? = null
                                    if (fileChooserParams.isCaptureEnabled && mimes.any { it == "*/*" || it.startsWith("image/") }) {
                                        runCatching {
                                            val capDir = File(ctx.cacheDir, "next_capture").apply { mkdirs() }
                                            val capFile = File(capDir, "capture_${System.currentTimeMillis()}.jpg")
                                            val capUri = FileProvider.getUriForFile(ctx, "${ctx.packageName}.fileprovider", capFile)
                                            val cam = Intent(MediaStore.ACTION_IMAGE_CAPTURE).apply {
                                                putExtra(MediaStore.EXTRA_OUTPUT, capUri)
                                                addFlags(Intent.FLAG_GRANT_WRITE_URI_PERMISSION or Intent.FLAG_GRANT_READ_URI_PERMISSION)
                                            }
                                            if (cam.resolveActivity(ctx.packageManager) != null) {
                                                pendingCameraFile = capFile
                                                pendingCameraUri = capUri
                                                captureIntent = cam
                                            } else {
                                                capFile.delete()
                                            }
                                        }
                                    }

                                    val launchIntent = if (captureIntent != null && fileChooserParams.isCaptureEnabled) {
                                        Intent.createChooser(contentIntent, tr("拍摄或选择图片", "Take photo or select file")).apply {
                                            putExtra(Intent.EXTRA_INITIAL_INTENTS, arrayOf(captureIntent))
                                        }
                                    } else {
                                        Intent.createChooser(contentIntent, tr("选择图片或文件", "Select image or file"))
                                    }

                                    return runCatching {
                                        fileChooserLauncher.launch(launchIntent)
                                        true
                                    }.getOrElse {
                                        pendingCameraFile?.delete()
                                        pendingCameraFile = null
                                        pendingCameraUri = null
                                        pendingFileCallback = null
                                        false
                                    }
                                }

                                override fun onCreateWindow(
                                    view: WebView,
                                    isDialog: Boolean,
                                    isUserGesture: Boolean,
                                    resultMsg: Message?,
                                ): Boolean {
                                    val transport = resultMsg?.obj as? WebView.WebViewTransport ?: return false
                                    val tempWeb = WebView(view.context)
                                    tempWeb.webViewClient = object : WebViewClient() {
                                        private var handled = false
                                        override fun shouldOverrideUrlLoading(v: WebView, req: WebResourceRequest): Boolean {
                                            if (handled) return true
                                            handled = true
                                            val target = req.url?.toString().orEmpty()
                                            when (val dec = UnifiedNextLogic.classifyNavigation(target, activeHandshake.origin, isMainFrame = true)) {
                                                is UnifiedNavDecision.ExitToLegacy -> onExitToLegacy(dec.target)
                                                is UnifiedNavDecision.OpenExternal -> openExternal(dec.url)
                                                UnifiedNavDecision.AllowInWebView -> {
                                                    if (target.contains("/api/")) view.loadUrl(target) else openExternal(target)
                                                }
                                                UnifiedNavDecision.Cancel -> Unit
                                            }
                                            v.destroy()
                                            return true
                                        }
                                    }
                                    transport.webView = tempWeb
                                    resultMsg.sendToTarget()
                                    return true
                                }
                            }
                            webViewRef = web
                            web.loadUrl(activeHandshake.entryUrl)
                            web
                        },
                        onRelease = { view ->
                            webViewRef = null
                            (view as? WebView)?.apply {
                                removeJavascriptInterface("OwnwardAndroidBridge")
                                stopLoading()
                                destroy()
                            }
                        },
                    )
                    if (!isWebReady) {
                        OutlinedButton(
                            onClick = { onExitToLegacy(UnifiedExitTarget(tab = "more")) },
                            modifier = Modifier.align(Alignment.TopEnd).padding(top = 8.dp, end = 12.dp),
                        ) {
                            Text(tr("切回旧原生版", "Legacy Native"))
                        }
                    }
                }
            }
        }
    }
}
