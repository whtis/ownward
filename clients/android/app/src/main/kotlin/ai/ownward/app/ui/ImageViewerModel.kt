package ai.ownward.app.ui

import kotlin.math.abs
import kotlin.math.max
import kotlin.math.min

/**
 * 全屏看图的纯逻辑（不碰 Compose，JVM 单测见 ImageViewerModelTest）。
 *
 * 坐标约定：图片按 Fit 摆在视口正中，graphicsLayer 以视口中心为原点缩放，再平移 (offsetX, offsetY)。
 * 屏幕点 = 中心 + 平移 + (内容点 − 中心) × 缩放。
 */
object ImageZoom {
    const val MIN_SCALE = 1f
    const val MAX_SCALE = 5f
    /** 双击放大到的倍数 */
    const val DOUBLE_TAP_SCALE = 2.5f
    /** 比 1× 大这么一点也当没放大（浮点误差、缩回来没缩干净） */
    private const val EPS = 0.01f

    fun clampScale(scale: Float): Float = scale.coerceIn(MIN_SCALE, MAX_SCALE)

    fun isZoomed(scale: Float): Boolean = scale > MIN_SCALE + EPS

    /** 双击：没放大 → 2.5×，已放大（不管放到多大）→ 回 1× */
    fun doubleTapTarget(scale: Float): Float = if (isZoomed(scale)) MIN_SCALE else DOUBLE_TAP_SCALE

    /** 图片 Fit 进视口后的显示尺寸；图片尺寸未知（还没加载完）按铺满视口算 */
    fun fitSize(imageW: Float, imageH: Float, viewW: Float, viewH: Float): Pair<Float, Float> {
        if (imageW <= 0f || imageH <= 0f || viewW <= 0f || viewH <= 0f) return viewW to viewH
        val k = min(viewW / imageW, viewH / imageH)
        return imageW * k to imageH * k
    }

    /** 某一轴上平移的最大幅度：放大后超出视口的那一半；没超出就是 0（居中、不许拖） */
    fun maxPan(fit: Float, view: Float, scale: Float): Float = max(0f, (fit * scale - view) / 2f)

    /** 平移夹进边界：图片边缘不会被拖进视口里面 */
    fun clampOffset(
        offsetX: Float, offsetY: Float, scale: Float,
        fitW: Float, fitH: Float, viewW: Float, viewH: Float,
    ): Pair<Float, Float> {
        val mx = maxPan(fitW, viewW, scale)
        val my = maxPan(fitH, viewH, scale)
        return offsetX.coerceIn(-mx, mx) to offsetY.coerceIn(-my, my)
    }

    /**
     * 以 (focusX, focusY)（视口坐标）为中心从 oldScale 缩到 newScale：手指 / 双击点下的那块内容留在原地。
     * 返回未夹紧的新平移，调用方再 clampOffset。
     */
    fun offsetForZoom(
        focusX: Float, focusY: Float, viewW: Float, viewH: Float,
        oldScale: Float, newScale: Float, offsetX: Float, offsetY: Float,
    ): Pair<Float, Float> {
        if (oldScale <= 0f) return offsetX to offsetY
        val fx = focusX - viewW / 2f
        val fy = focusY - viewH / 2f
        val k = newScale / oldScale
        return (fx - (fx - offsetX) * k) to (fy - (fy - offsetY) * k)
    }
}

/** 1× 时下滑关闭 */
object ImageDismiss {
    /** 拖过视口高度的这个比例就关 */
    const val DISTANCE_FRACTION = 0.18f
    /** 或者往下甩得够快（px/s） */
    const val FLING_VELOCITY = 1800f
    /** 拖到视口高度的一半时背景淡到这个透明度为止 */
    private const val MIN_ALPHA = 0.2f

    /** 只认往下拖；往上拖不动（跟手位移夹在 ≥ 0） */
    fun dragOffset(dy: Float): Float = max(0f, dy)

    fun shouldDismiss(dy: Float, velocityY: Float, viewH: Float): Boolean {
        if (dy <= 0f) return false
        if (velocityY >= FLING_VELOCITY) return true
        return viewH > 0f && dy >= viewH * DISTANCE_FRACTION
    }

    /** 背景跟着位移淡出：0 → 1，拖到半屏 → MIN_ALPHA */
    fun backgroundAlpha(dy: Float, viewH: Float): Float {
        if (viewH <= 0f) return 1f
        val p = (abs(dy) / (viewH / 2f)).coerceIn(0f, 1f)
        return 1f - (1f - MIN_ALPHA) * p
    }
}

/** 查看器上的文案与分享文件类型 */
object ImageViewerText {
    /** 顶部计数「2 / 5」；只有一张不显示 */
    fun counter(index: Int, count: Int): String = if (count <= 1) "" else "${index + 1} / $count"

    /** 缩略图的无障碍描述：一张就「查看图片」，多张带「第 n 张，共 m 张」 */
    fun thumbDescription(index: Int, count: Int): String =
        if (count <= 1) tr("查看图片", "View image")
        else tr("查看图片，第 ${index + 1} 张，共 $count 张", "View image ${index + 1} of $count")

    /** 查看器里当前图的无障碍描述 */
    fun pageDescription(index: Int, count: Int): String =
        if (count <= 1) tr("图片", "Image")
        else tr("图片，第 ${index + 1} 张，共 $count 张", "Image ${index + 1} of $count")

    /** 按文件头认图片格式（分享出去的文件要带对扩展名和 MIME）→ (MIME, 扩展名)；认不出给 null，调用方重新编码成 PNG */
    fun sniffImage(head: ByteArray): Pair<String, String>? {
        fun at(i: Int) = if (i < head.size) head[i].toInt() and 0xff else -1
        fun ascii(from: Int, s: String) = s.indices.all { at(from + it) == s[it].code }
        return when {
            at(0) == 0x89 && ascii(1, "PNG") -> "image/png" to "png"
            at(0) == 0xff && at(1) == 0xd8 && at(2) == 0xff -> "image/jpeg" to "jpg"
            ascii(0, "GIF8") -> "image/gif" to "gif"
            ascii(0, "RIFF") && ascii(8, "WEBP") -> "image/webp" to "webp"
            else -> null
        }
    }
}
