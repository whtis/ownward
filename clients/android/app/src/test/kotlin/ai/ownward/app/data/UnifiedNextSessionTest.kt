package ai.ownward.app.data

import okhttp3.OkHttpClient
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import java.io.IOException

class UnifiedNextSessionTest {

    @Test
    fun `builds android shell next entry url cleanly`() {
        assertEquals(
            "https://mac.tail.ts.net:8443/next?shell=android&lang=zh",
            UnifiedNextLogic.nextEntryUrl("https://mac.tail.ts.net:8443/", english = false),
        )
        assertEquals(
            "http://127.0.0.1:4517/next?shell=android&lang=en&tab=today&item=t-1",
            UnifiedNextLogic.nextEntryUrl("http://127.0.0.1:4517", english = true, tab = "today", item = "t-1"),
        )
    }

    @Test
    fun `classifies exit-next with frame context, share preview iframe, subpaths and uri security`() {
        val host = "https://host.example.com:8443"

        assertEquals(
            UnifiedNavDecision.ExitToLegacy(UnifiedExitTarget(tab = "notes", item = "x", path = "ownward/2026-12-31.md")),
            UnifiedNextLogic.classifyNavigation(
                "ownward-shell://exit-next?tab=notes&item=x&path=ownward%2F2026-12-31.md",
                host,
                isMainFrame = true,
            ),
        )
        // 子框架不得触发退出协议
        assertEquals(
            UnifiedNavDecision.Cancel,
            UnifiedNextLogic.classifyNavigation("ownward-shell://exit-next?tab=today", host, isMainFrame = false),
        )
        assertEquals(
            UnifiedNavDecision.AllowInWebView,
            UnifiedNextLogic.classifyNavigation("https://host.example.com:8443/next?tab=roles", host),
        )
        // 主框架 /share/ 外跳，资料库沙箱子框架 /share/...?preview=1 允许内嵌加载
        assertEquals(
            UnifiedNavDecision.OpenExternal("https://host.example.com:8443/share/code/abc?preview=1"),
            UnifiedNextLogic.classifyNavigation("https://host.example.com:8443/share/code/abc?preview=1", host, isMainFrame = true),
        )
        assertEquals(
            UnifiedNavDecision.AllowInWebView,
            UnifiedNextLogic.classifyNavigation("https://host.example.com:8443/share/code/abc?preview=1", host, isMainFrame = false),
        )
        assertEquals(
            UnifiedNavDecision.OpenExternal("https://host.example.com:9443/next"),
            UnifiedNextLogic.classifyNavigation("https://host.example.com:9443/next", host, isMainFrame = true),
        )
        assertEquals(
            UnifiedNavDecision.Cancel,
            UnifiedNextLogic.classifyNavigation("javascript:alert(1)", host),
        )

        // 子路径代理部署检测
        assertEquals(null, UnifiedNextLogic.unsupportedSubpath("https://host.example.com:8443/"))
        assertEquals("/ownward", UnifiedNextLogic.unsupportedSubpath("https://host.example.com/ownward"))

        // 文件选择器 URI 与 MIME 安全校验
        assertEquals(listOf("image/png", "image/*"), UnifiedNextLogic.normalizeAllowedMimeTypes(arrayOf(".png, image/*")))
        assertTrue(UnifiedNextLogic.mimeMatchesAllowed("image/jpeg", listOf("image/*")))
        assertFalse(UnifiedNextLogic.mimeMatchesAllowed("application/pdf", listOf("image/*")))
        assertFalse(UnifiedNextLogic.isAllowedChosenUriSchemeAndPath("file", "/data/data/ai.ownward.app/shared_prefs/s.xml", "/data/data/ai.ownward.app"))
        assertFalse(UnifiedNextLogic.isAllowedChosenUriSchemeAndPath("content", "/data/data/ai.ownward.app/files/secret", "/data/data/ai.ownward.app"))
        assertTrue(UnifiedNextLogic.isAllowedChosenUriSchemeAndPath("content", "/document/image:42", "/data/data/ai.ownward.app"))
    }

    @Test
    fun `filters Set-Cookie headers strictly to ownward_token and ownward_ui_session on matching host`() {
        val host = "https://host.example.com:8443"
        val cookies = listOf(
            "ownward_token=tok123; Path=/; HttpOnly; SameSite=Strict; Secure",
            "ownward_ui_session=sess456; Domain=host.example.com; Path=/; HttpOnly; SameSite=Strict",
            "evil_cookie=1; Path=/",
            "ownward_token=stolen; Domain=attacker.example.com; Path=/",
        )
        val filtered = UnifiedNextLogic.filterSetCookieHeaders(cookies, host)
        assertEquals(2, filtered.size)
        assertTrue(filtered[0].startsWith("ownward_token=tok123"))
        assertTrue(filtered[1].startsWith("ownward_ui_session=sess456"))
    }

    @Test
    fun `handshake authenticates via Bearer POST without token in URL and rejects older hosts or redirects`() {
        val directHttp = OkHttpClient.Builder()
            .followRedirects(false)
            .followSslRedirects(false)
            .build()

        MockWebServer().use { server ->
            server.enqueue(
                MockResponse()
                    .setResponseCode(200)
                    .setHeader("Content-Type", "application/json")
                    .addHeader("Set-Cookie", "ownward_token=secret123; Path=/; HttpOnly; SameSite=Strict")
                    .addHeader("Set-Cookie", "ownward_ui_session=ui999; Path=/; HttpOnly; SameSite=Strict")
                    .addHeader("Set-Cookie", "untrusted=1; Path=/")
                    .setBody("""{"ok":true,"authRequired":true,"authenticated":true,"nextWorkbench":true}"""),
            )
            val base = server.url("/").toString().trimEnd('/')
            val hs = UnifiedNextHandshake.authenticate(base, "secret123", english = false, directHttp = directHttp)
            val recorded = server.takeRequest()
            assertEquals("POST", recorded.method)
            assertEquals("/api/auth/session", recorded.path)
            assertEquals("Bearer secret123", recorded.getHeader("Authorization"))
            assertFalse(hs.entryUrl.contains("secret123"))
            assertEquals(2, hs.setCookies.size)

            // 旧版 4.15.0 主机（不返回 nextWorkbench: true）应友好报错提示升级或回退
            server.enqueue(
                MockResponse()
                    .setResponseCode(200)
                    .setHeader("Content-Type", "application/json")
                    .setBody("""{"ok":true,"authRequired":false,"authenticated":true}"""),
            )
            try {
                UnifiedNextHandshake.authenticate(base, "secret123", english = false, directHttp = directHttp)
                fail("Expected IOException when host lacks nextWorkbench")
            } catch (_: IOException) {
                // expected
            }
            server.takeRequest()

            // 302 跳转必须直接拒绝，防止向未配对主机泄露会话
            server.enqueue(MockResponse().setResponseCode(302).setHeader("Location", "https://other.example/"))
            try {
                UnifiedNextHandshake.authenticate(base, "secret123", english = false, directHttp = directHttp)
                fail("Expected ApiException on 302 redirect")
            } catch (e: ApiException) {
                assertEquals(302, e.code)
            }
            server.takeRequest()
        }
    }
}
