package ai.ownward.app.ui

import ai.ownward.app.BuildConfig
import android.content.ClipData
import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.net.Uri
import android.view.ViewGroup
import android.view.WindowManager
import android.widget.Toast
import androidx.compose.animation.core.FastOutSlowInEasing
import androidx.compose.animation.core.animate
import androidx.compose.animation.core.tween
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.gestures.calculateCentroid
import androidx.compose.foundation.gestures.calculatePan
import androidx.compose.foundation.gestures.calculateZoom
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.WindowInsetsSides
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.only
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.pager.HorizontalPager
import androidx.compose.foundation.pager.rememberPagerState
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.BrokenImage
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.Share
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.Stable
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.isSpecified
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.input.pointer.positionChange
import androidx.compose.ui.input.pointer.positionChanged
import androidx.compose.ui.input.pointer.util.VelocityTracker
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.semantics.CustomAccessibilityAction
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.customActions
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import androidx.compose.ui.window.DialogWindowProvider
import androidx.core.content.FileProvider
import androidx.core.graphics.drawable.toBitmap
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import coil.compose.AsyncImage
import coil.compose.AsyncImagePainter
import coil.imageLoader
import coil.request.ImageRequest
import coil.request.SuccessResult
import coil.size.Precision
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.ByteArrayOutputStream
import java.io.File
import kotlin.math.abs
import kotlin.math.hypot
import kotlin.math.max

/**
 * 图片请求：缩略图、全屏查看器、分享共用一份——同一个 data 就命中 Coil 同一份内存 / 磁盘缓存。
 * data 是 daemon 的绝对 URL（字符串，带 auth 头）或本地 Uri（刚选、还没发出去的附件）。
 */
fun ownwardImageRequest(context: Context, data: Any, auth: Pair<String, String>?): ImageRequest.Builder =
    ImageRequest.Builder(context)
        .data(data)
        .apply { if (data is String) auth?.let { (h, v) -> setHeader(h, v) } }

/** 缩略图可点开看大图：按钮语义 +「查看图片（第 n 张，共 m 张）」，clip 之后再接，涟漪才是圆角的 */
fun Modifier.viewerThumb(index: Int, count: Int, onOpen: () -> Unit): Modifier = this
    .clickable(role = Role.Button, onClickLabel = tr("查看图片", "View image"), onClick = onOpen)
    .semantics { contentDescription = ImageViewerText.thumbDescription(index, count) }

/** 一张图的缩放 / 平移状态（视口坐标，规则见 ImageZoom） */
@Stable
private class ZoomState {
    var scale by mutableFloatStateOf(1f)
    var offsetX by mutableFloatStateOf(0f)
    var offsetY by mutableFloatStateOf(0f)
    // 视口 / 图片尺寸只在手势回调里按需读（不参与组合），故意不做成可观察状态，免得每次 onSizeChanged 都重组（评审 M）
    var viewW = 0f
    var viewH = 0f
    var imageW = 0f
    var imageH = 0f

    fun reset() { scale = 1f; offsetX = 0f; offsetY = 0f }

    /** 以 focus 为中心缩放 zoomChange 倍、再平移 pan，最后夹进边界 */
    fun transform(focus: Offset, zoomChange: Float, panX: Float, panY: Float) {
        val s = ImageZoom.clampScale(scale * zoomChange)
        val (ox, oy) = ImageZoom.offsetForZoom(focus.x, focus.y, viewW, viewH, scale, s, offsetX, offsetY)
        val (fw, fh) = ImageZoom.fitSize(imageW, imageH, viewW, viewH)
        val (cx, cy) = ImageZoom.clampOffset(ox + panX, oy + panY, s, fw, fh, viewW, viewH)
        scale = s; offsetX = cx; offsetY = cy
    }

    /** 双击：缩到 target（以点击处为中心）；系统关了动画就直接跳到终态 */
    suspend fun animateZoomTo(target: Float, focus: Offset, snap: Boolean) {
        val s1 = ImageZoom.clampScale(target)
        val (ox, oy) = ImageZoom.offsetForZoom(focus.x, focus.y, viewW, viewH, scale, s1, offsetX, offsetY)
        val (fw, fh) = ImageZoom.fitSize(imageW, imageH, viewW, viewH)
        val (x1, y1) = ImageZoom.clampOffset(ox, oy, s1, fw, fh, viewW, viewH)
        if (snap) { scale = s1; offsetX = x1; offsetY = y1; return }
        val s0 = scale; val x0 = offsetX; val y0 = offsetY
        animate(0f, 1f, animationSpec = tween(220, easing = FastOutSlowInEasing)) { t, _ ->
            scale = s0 + (s1 - s0) * t
            offsetX = x0 + (x1 - x0) * t
            offsetY = y0 + (y1 - y0) * t
        }
    }
}

/**
 * 全屏看图：黑底沉浸 Dialog，多张左右翻页，双指缩放 1×–5×、双击 1× ↔ 2.5×、放大后拖动平移（不翻页），
 * 1× 时下滑关闭；返回键、右上角 × 也关。images 的元素同 [ownwardImageRequest] 的 data。
 */
@Composable
fun ImageViewer(images: List<Any>, startIndex: Int, auth: Pair<String, String>?, onDismiss: () -> Unit) {
    if (images.isEmpty()) return
    Dialog(
        onDismissRequest = onDismiss,
        properties = DialogProperties(usePlatformDefaultWidth = false, decorFitsSystemWindows = false),
    ) {
        ImmersiveWindow()
        ViewerContent(images, startIndex.coerceIn(0, images.size - 1), auth, onDismiss)
    }
}

/** Dialog 窗口铺满屏幕、不压暗底下（下滑淡出时能透出会话）、藏起状态栏和导航栏（边缘一划临时出来） */
@Composable
private fun ImmersiveWindow() {
    val view = LocalView.current
    DisposableEffect(view) {
        val window = (view.parent as? DialogWindowProvider)?.window
        if (window != null) {
            window.setLayout(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT)
            window.setDimAmount(0f)
            if (android.os.Build.VERSION.SDK_INT >= android.os.Build.VERSION_CODES.P) {
                window.attributes = window.attributes.apply {
                    layoutInDisplayCutoutMode = WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES
                }
            }
            WindowCompat.getInsetsController(window, view).apply {
                systemBarsBehavior = WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
                hide(WindowInsetsCompat.Type.systemBars())
            }
        }
        // Dialog 关掉时自己的 window 跟着销毁、宿主的系统栏本来就在；仍显式恢复，不依赖这个实现细节（评审 H）
        onDispose { if (window != null) WindowCompat.getInsetsController(window, view).show(WindowInsetsCompat.Type.systemBars()) }
    }
}

@Composable
private fun ViewerContent(images: List<Any>, startIndex: Int, auth: Pair<String, String>?, onDismiss: () -> Unit) {
    val count = images.size
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val snap = reduceMotion()
    val pager = rememberPagerState(initialPage = startIndex) { count }
    val zooms = remember(count) { List(count) { ZoomState() } }
    var dismissDy by remember { mutableFloatStateOf(0f) }
    var viewH by remember { mutableFloatStateOf(0f) }
    var sharing by remember { mutableStateOf(false) }
    val zoomed by remember(zooms) { derivedStateOf { ImageZoom.isZoomed(zooms[pager.currentPage].scale) } }

    // 翻走的那页回到 1×，翻回来不会停在上次放大的角落
    LaunchedEffect(pager.settledPage) {
        zooms.forEachIndexed { i, z -> if (i != pager.settledPage) z.reset() }
    }

    fun close() {
        scope.launch {
            if (!snap && viewH > 0f) {
                animate(dismissDy, viewH, animationSpec = tween(160)) { v, _ -> dismissDy = v }
            }
            onDismiss()
        }
    }

    fun goTo(page: Int) {
        if (page !in 0 until count) return
        scope.launch { if (snap) pager.scrollToPage(page) else pager.animateScrollToPage(page) }
    }

    val bgAlpha = ImageDismiss.backgroundAlpha(dismissDy, viewH)
    Box(
        Modifier
            .fillMaxSize()
            .onSizeChanged { viewH = it.height.toFloat() }
            .background(Color.Black.copy(alpha = bgAlpha)),
    ) {
        HorizontalPager(
            state = pager,
            userScrollEnabled = !zoomed,
            beyondViewportPageCount = 1,
            key = { it },
            modifier = Modifier
                .fillMaxSize()
                .semantics {
                    // TalkBack：上一张 / 下一张（三指左右划之外的显式入口）
                    customActions = buildList {
                        if (pager.currentPage > 0) add(CustomAccessibilityAction(tr("上一张", "Previous image")) { goTo(pager.currentPage - 1); true })
                        if (pager.currentPage < count - 1) add(CustomAccessibilityAction(tr("下一张", "Next image")) { goTo(pager.currentPage + 1); true })
                    }
                },
        ) { page ->
            ZoomableImage(
                model = images[page],
                auth = auth,
                zoom = zooms[page],
                snap = snap,
                description = ImageViewerText.pageDescription(page, count),
                dismissOffset = { if (page == pager.currentPage) dismissDy else 0f },
                onDismissDrag = { dy -> dismissDy = ImageDismiss.dragOffset(dismissDy + dy) },
                onDismissEnd = { velocity ->
                    if (ImageDismiss.shouldDismiss(dismissDy, velocity, viewH)) close()
                    else scope.launch {
                        if (snap) dismissDy = 0f
                        else animate(dismissDy, 0f, animationSpec = tween(180)) { v, _ -> dismissDy = v }
                    }
                },
            )
        }

        // 顶栏：计数 + 分享 + 关闭；底下一层渐变，白底截图上也看得清
        Row(
            Modifier
                .fillMaxWidth()
                .graphicsLayer { alpha = bgAlpha }
                .background(Brush.verticalGradient(listOf(Color.Black.copy(alpha = 0.55f), Color.Transparent)))
                .windowInsetsPadding(WindowInsets.safeDrawing.only(WindowInsetsSides.Top + WindowInsetsSides.Horizontal))
                .padding(horizontal = 4.dp, vertical = 4.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            val counter = ImageViewerText.counter(pager.currentPage, count)
            if (counter.isNotEmpty()) Text(
                counter,
                color = Color.White,
                style = MaterialTheme.typography.titleSmall,
                modifier = Modifier
                    .padding(start = 12.dp)
                    .weight(1f)
                    .semantics {
                        liveRegion = LiveRegionMode.Polite
                        contentDescription = ImageViewerText.pageDescription(pager.currentPage, count)
                    },
            ) else Spacer(Modifier.weight(1f))
            IconButton(
                enabled = !sharing,
                onClick = {
                    sharing = true
                    scope.launch {
                        val ok = runCatching { shareImage(context, images[pager.currentPage], auth) }.getOrDefault(false)
                        sharing = false
                        if (!ok) Toast.makeText(context, tr("图片还没加载出来，分享不了", "Image not loaded yet, can't share"), Toast.LENGTH_SHORT).show()
                    }
                },
            ) {
                if (sharing) CircularProgressIndicator(Modifier.size(20.dp), color = Color.White, strokeWidth = 2.dp)
                else Icon(Icons.Filled.Share, tr("分享", "Share"), tint = Color.White)
            }
            IconButton(onClick = { close() }) {
                Icon(Icons.Filled.Close, tr("关闭", "Close"), tint = Color.White)
            }
        }
    }
}

/** 单指 / 双指手势分派：还没过 slop 不认领；两指 / 已放大 → 缩放平移；1× 往下 → 下滑关闭；1× 横向 → 交给翻页 */
private enum class Drag { UNDECIDED, TRANSFORM, DISMISS, PASS }

@Composable
private fun ZoomableImage(
    model: Any,
    auth: Pair<String, String>?,
    zoom: ZoomState,
    snap: Boolean,
    description: String,
    dismissOffset: () -> Float,
    onDismissDrag: (Float) -> Unit,
    onDismissEnd: (velocityY: Float) -> Unit,
) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    var retry by remember { mutableIntStateOf(0) }
    var state by remember { mutableStateOf<AsyncImagePainter.State>(AsyncImagePainter.State.Empty) }
    // 解码上限：屏幕长边 ×2（放大后不至于糊），封顶 4096；INEXACT 不会把小图放大解码
    val limit = remember(context) {
        val m = context.resources.displayMetrics
        (max(m.widthPixels, m.heightPixels) * 2).coerceIn(1024, 4096)
    }
    val request = remember(model, retry, limit) {
        ownwardImageRequest(context, model, auth)
            .size(limit)
            .precision(Precision.INEXACT)
            .placeholderMemoryCacheKey(model.toString()) // 大图解码前先垫着缩略图那份
            .setParameter("retry", retry, memoryCacheKey = null)
            .build()
    }
    val currentDismissDrag by rememberUpdatedState(onDismissDrag)
    val currentDismissEnd by rememberUpdatedState(onDismissEnd)

    Box(
        Modifier
            .fillMaxSize()
            .onSizeChanged { zoom.viewW = it.width.toFloat(); zoom.viewH = it.height.toFloat() }
            .pointerInput(zoom) {
                detectTapGestures(onDoubleTap = { pos ->
                    scope.launch { zoom.animateZoomTo(ImageZoom.doubleTapTarget(zoom.scale), pos, snap) }
                })
            }
            .pointerInput(zoom) {
                awaitEachGesture {
                    val down = awaitFirstDown(requireUnconsumed = false)
                    val tracker = VelocityTracker()
                    tracker.addPosition(down.uptimeMillis, down.position)
                    var mode = Drag.UNDECIDED
                    var accX = 0f
                    var accY = 0f
                    val slop = viewConfiguration.touchSlop
                    do {
                        val event = awaitPointerEvent()
                        val pressed = event.changes.count { it.pressed }
                        event.changes.firstOrNull { it.id == down.id }?.let { tracker.addPosition(it.uptimeMillis, it.position) }
                        var carryX = 0f
                        var carryY = 0f
                        if (mode == Drag.UNDECIDED) {
                            val p = event.calculatePan()
                            accX += p.x; accY += p.y
                            if (pressed >= 2) mode = Drag.TRANSFORM
                            else if (hypot(accX, accY) > slop) {
                                mode = when {
                                    ImageZoom.isZoomed(zoom.scale) -> Drag.TRANSFORM
                                    abs(accY) > abs(accX) && accY > 0f -> Drag.DISMISS
                                    else -> Drag.PASS
                                }
                                // 过 slop 前攒下的那段位移补上，不然起手会顿一下
                                carryX = accX - p.x; carryY = accY - p.y
                            }
                        }
                        when (mode) {
                            Drag.TRANSFORM -> {
                                val zoomChange = event.calculateZoom()
                                val pan = event.calculatePan()
                                val centroid = event.calculateCentroid(useCurrent = false)
                                if (centroid.isSpecified) zoom.transform(centroid, zoomChange, pan.x + carryX, pan.y + carryY)
                                event.changes.forEach { if (it.positionChanged()) it.consume() }
                            }
                            Drag.DISMISS -> {
                                val ch = event.changes.firstOrNull { it.id == down.id } ?: event.changes.first()
                                currentDismissDrag(ch.positionChange().y + carryY)
                                event.changes.forEach { it.consume() }
                            }
                            else -> Unit
                        }
                    } while (event.changes.any { it.pressed })
                    if (mode == Drag.DISMISS) currentDismissEnd(tracker.calculateVelocity().y)
                }
            },
        contentAlignment = Alignment.Center,
    ) {
        AsyncImage(
            model = request,
            contentDescription = description,
            contentScale = ContentScale.Fit,
            onState = { st ->
                state = st
                if (st is AsyncImagePainter.State.Success) {
                    val s = st.painter.intrinsicSize
                    if (s.isSpecified) { zoom.imageW = s.width; zoom.imageH = s.height }
                }
            },
            modifier = Modifier
                .fillMaxSize()
                .graphicsLayer {
                    scaleX = zoom.scale
                    scaleY = zoom.scale
                    translationX = zoom.offsetX
                    translationY = zoom.offsetY + dismissOffset()
                },
        )
        when (state) {
            is AsyncImagePainter.State.Loading -> CircularProgressIndicator(color = Color.White, modifier = Modifier.size(36.dp))
            is AsyncImagePainter.State.Error -> Column(
                horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Icon(Icons.Filled.BrokenImage, null, tint = Color.White.copy(alpha = 0.7f), modifier = Modifier.size(40.dp))
                Text(tr("图片加载失败", "Couldn't load image"), color = Color.White, style = MaterialTheme.typography.bodyMedium)
                TextButton(onClick = { retry++ }) { Text(tr("重试", "Retry")) }
            }
            else -> Unit
        }
    }
}

/**
 * 分享当前图：优先拿 Coil 磁盘缓存里的原始字节（daemon 图），本地附件读 Uri，都没有就让 Coil 拉一遍再取，
 * 最后兜底把解码出的位图重新编码成 PNG。写进 cache/shared_images/ 经 FileProvider 给 ACTION_SEND——
 * 不申请存储权限，存相册走分享面板里的相册 / 文件应用。返回 false = 图拿不到。
 */
private suspend fun shareImage(context: Context, model: Any, auth: Pair<String, String>?): Boolean {
    val file = withContext(Dispatchers.IO) {
        val loader = context.imageLoader
        fun cached(key: String): ByteArray? = loader.diskCache?.openSnapshot(key)?.use { snap ->
            loader.diskCache?.fileSystem?.read(snap.data) { readByteArray() }
        }
        var bytes: ByteArray? = cached(model.toString())
            ?: (model as? Uri)?.let { uri -> runCatching { context.contentResolver.openInputStream(uri)?.use { it.readBytes() } }.getOrNull() }
        if (bytes == null) {
            val r = loader.execute(ownwardImageRequest(context, model, auth).allowHardware(false).build())
            if (r is SuccessResult) bytes = r.diskCacheKey?.let(::cached) ?: r.drawable.toBitmap().toPng()
        }
        val data = bytes ?: return@withContext null
        var kind = ImageViewerText.sniffImage(data.copyOf(16))
        val out = if (kind != null) data else {
            kind = "image/png" to "png"
            android.graphics.BitmapFactory.decodeByteArray(data, 0, data.size)?.toPng() ?: return@withContext null
        }
        shareImageFile(context, kind.second).apply { writeBytes(out) } to kind.first
    } ?: return false
    launchImageShare(context, file.first, file.second)
    return true
}

internal suspend fun shareCardImage(context: Context, image: Bitmap) {
    val file = withContext(Dispatchers.IO) {
        shareImageFile(context, "png").apply {
            outputStream().use { check(image.compress(Bitmap.CompressFormat.PNG, 100, it)) }
        }
    }
    launchImageShare(context, file, "image/png")
}

private fun shareImageFile(context: Context, extension: String): File {
    val dir = File(context.cacheDir, "shared_images").apply { mkdirs() }
    // 接收方可能还在读，下一次分享时再清理一小时前的临时图。
    dir.listFiles()?.filter { System.currentTimeMillis() - it.lastModified() > 3_600_000 }?.forEach { it.delete() }
    return File.createTempFile("ownward-", ".$extension", dir)
}

private fun launchImageShare(context: Context, f: File, mime: String) {
    val uri = FileProvider.getUriForFile(context, BuildConfig.APPLICATION_ID + ".fileprovider", f)
    val send = Intent(Intent.ACTION_SEND).apply {
        type = mime
        putExtra(Intent.EXTRA_STREAM, uri)
        clipData = ClipData.newRawUri("", uri) // 分享面板的预览图也要读权限
        addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
    }
    context.startActivity(Intent.createChooser(send, tr("分享图片", "Share image")).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
}

private fun Bitmap.toPng(): ByteArray = ByteArrayOutputStream().also { compress(Bitmap.CompressFormat.PNG, 100, it) }.toByteArray()
