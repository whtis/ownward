package ai.ownward.app.ui

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

private const val D = 0.001f

class ImageViewerModelTest {
    @Test
    fun `缩放夹在 1× 到 5×`() {
        assertEquals(1f, ImageZoom.clampScale(0.3f), D)
        assertEquals(1f, ImageZoom.clampScale(1f), D)
        assertEquals(3.2f, ImageZoom.clampScale(3.2f), D)
        assertEquals(5f, ImageZoom.clampScale(9f), D)
        assertFalse(ImageZoom.isZoomed(1.005f))  // 浮点误差不算放大
        assertTrue(ImageZoom.isZoomed(1.2f))
    }

    @Test
    fun `双击：1× 去 2_5×，放大了不管多大都回 1×`() {
        assertEquals(2.5f, ImageZoom.doubleTapTarget(1f), D)
        assertEquals(1f, ImageZoom.doubleTapTarget(2.5f), D)
        assertEquals(1f, ImageZoom.doubleTapTarget(4.8f), D)
        assertEquals(1f, ImageZoom.doubleTapTarget(1.3f), D)
    }

    @Test
    fun `Fit 尺寸：宽图贴左右，高图贴上下，尺寸未知铺满`() {
        // 视口 1000×2000，图 2000×1000（宽图）→ 1000×500
        val (w1, h1) = ImageZoom.fitSize(2000f, 1000f, 1000f, 2000f)
        assertEquals(1000f, w1, D); assertEquals(500f, h1, D)
        // 图 500×4000（长截图）→ 250×2000
        val (w2, h2) = ImageZoom.fitSize(500f, 4000f, 1000f, 2000f)
        assertEquals(250f, w2, D); assertEquals(2000f, h2, D)
        val (w3, h3) = ImageZoom.fitSize(0f, 0f, 1000f, 2000f)
        assertEquals(1000f, w3, D); assertEquals(2000f, h3, D)
    }

    @Test
    fun `平移边界：没超出视口的轴拖不动，超出的只能拖到边缘对齐`() {
        // 视口 1000×2000，Fit 后 1000×500；2× 后 2000×1000：x 可拖 ±500，y 仍在视口内 → 0
        assertEquals(500f, ImageZoom.maxPan(1000f, 1000f, 2f), D)
        assertEquals(0f, ImageZoom.maxPan(500f, 2000f, 2f), D)
        val (x, y) = ImageZoom.clampOffset(900f, -300f, 2f, 1000f, 500f, 1000f, 2000f)
        assertEquals(500f, x, D); assertEquals(0f, y, D)
        val (x2, y2) = ImageZoom.clampOffset(-200f, 0f, 2f, 1000f, 500f, 1000f, 2000f)
        assertEquals(-200f, x2, D); assertEquals(0f, y2, D)
        // 回到 1×：任何平移都归零
        val (x3, y3) = ImageZoom.clampOffset(123f, 456f, 1f, 1000f, 500f, 1000f, 2000f)
        assertEquals(0f, x3, D); assertEquals(0f, y3, D)
    }

    @Test
    fun `以焦点缩放：焦点下的内容留在原地`() {
        val vw = 1000f; val vh = 2000f
        // 1× 双击 (800, 1000) 到 2.5×：屏幕点 = 中心 + 平移 + (内容点 − 中心) × 缩放，内容点 (800,1000) 仍在 (800,1000)
        val (ox, oy) = ImageZoom.offsetForZoom(800f, 1000f, vw, vh, 1f, 2.5f, 0f, 0f)
        assertEquals(800f, vw / 2 + ox + (800f - vw / 2) * 2.5f, D)
        assertEquals(1000f, vh / 2 + oy + (1000f - vh / 2) * 2.5f, D)
        assertEquals(-450f, ox, D); assertEquals(0f, oy, D)
        // 点正中心：不平移
        val (cx, cy) = ImageZoom.offsetForZoom(500f, 1000f, vw, vh, 1f, 2.5f, 0f, 0f)
        assertEquals(0f, cx, D); assertEquals(0f, cy, D)
        // 已经放大、带平移再缩回 1×：k = 0.4，焦点下的内容也不动
        val (rx, _) = ImageZoom.offsetForZoom(800f, 1000f, vw, vh, 2.5f, 1f, -450f, 0f)
        assertEquals(0f, rx, D)
        // 缩放比例无效时原样返回
        assertEquals(7f to 8f, ImageZoom.offsetForZoom(1f, 1f, vw, vh, 0f, 2f, 7f, 8f))
    }

    @Test
    fun `下滑关闭：拖过 18% 视口高或甩得够快才关，往上拖不算`() {
        val h = 2000f
        assertFalse(ImageDismiss.shouldDismiss(300f, 0f, h))
        assertTrue(ImageDismiss.shouldDismiss(360f, 0f, h))
        assertTrue(ImageDismiss.shouldDismiss(40f, 2500f, h))   // 短距离快甩
        assertFalse(ImageDismiss.shouldDismiss(40f, 600f, h))
        assertFalse(ImageDismiss.shouldDismiss(-500f, 3000f, h)) // 往上甩不关
        assertFalse(ImageDismiss.shouldDismiss(0f, 3000f, h))
        assertEquals(0f, ImageDismiss.dragOffset(-80f), D)
        assertEquals(80f, ImageDismiss.dragOffset(80f), D)
    }

    @Test
    fun `下滑时背景跟手淡出，拖到半屏封底`() {
        val h = 2000f
        assertEquals(1f, ImageDismiss.backgroundAlpha(0f, h), D)
        assertEquals(0.6f, ImageDismiss.backgroundAlpha(500f, h), D)
        assertEquals(0.2f, ImageDismiss.backgroundAlpha(1000f, h), D)
        assertEquals(0.2f, ImageDismiss.backgroundAlpha(1900f, h), D)
        assertEquals(1f, ImageDismiss.backgroundAlpha(500f, 0f), D)  // 还没量到视口
    }

    @Test
    fun `计数与无障碍描述`() {
        assertEquals("", ImageViewerText.counter(0, 1))
        assertEquals("2 / 5", ImageViewerText.counter(1, 5))
        assertEquals("查看图片", ImageViewerText.thumbDescription(0, 1))
        assertEquals("查看图片，第 3 张，共 4 张", ImageViewerText.thumbDescription(2, 4))
        assertEquals("图片", ImageViewerText.pageDescription(0, 1))
        assertEquals("图片，第 1 张，共 2 张", ImageViewerText.pageDescription(0, 2))
    }

    @Test
    fun `分享按文件头认格式，认不出交给调用方转 PNG`() {
        fun b(vararg x: Int) = ByteArray(16).also { x.forEachIndexed { i, v -> it[i] = v.toByte() } }
        fun s(t: String) = ByteArray(16).also { t.forEachIndexed { i, c -> it[i] = c.code.toByte() } }
        assertEquals("image/png" to "png", ImageViewerText.sniffImage(b(0x89, 'P'.code, 'N'.code, 'G'.code)))
        assertEquals("image/jpeg" to "jpg", ImageViewerText.sniffImage(b(0xff, 0xd8, 0xff, 0xe0)))
        assertEquals("image/gif" to "gif", ImageViewerText.sniffImage(s("GIF89a")))
        assertEquals("image/webp" to "webp", ImageViewerText.sniffImage(s("RIFF\u0000\u0000\u0000\u0000WEBP")))
        assertNull(ImageViewerText.sniffImage(s("<html>")))
        assertNull(ImageViewerText.sniffImage(ByteArray(2)))
    }
}
