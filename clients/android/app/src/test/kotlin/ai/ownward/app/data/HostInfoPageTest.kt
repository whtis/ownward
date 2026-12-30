package ai.ownward.app.data

import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.net.InetAddress

class HostInfoPageTest {
    private val quotaSample = File(System.getProperty("ownward.payloads"), "quota_guide_page.json").readText()
    private val capSample = File(System.getProperty("ownward.payloads"), "model_capabilities_page.json").readText()
    private val forkSample = File(System.getProperty("ownward.payloads"), "fork_guide_page.json").readText()

    @Test fun endpointValidatesProviderAllowlist() {
        assertEquals(
            "/api/providers/quota-guide-page?v=1&lang=zh&provider=codex",
            HostInfoPage.endpointPath(HostInfoKind.QUOTA_GUIDE, "codex", false),
        )
        assertEquals(
            "/api/providers/quota-guide-page?v=1&lang=en&provider=agy",
            HostInfoPage.endpointPath(HostInfoKind.QUOTA_GUIDE, "agy", true),
        )
        assertEquals(
            "/api/providers/model-capabilities-page?v=1&lang=zh&provider=claude",
            HostInfoPage.endpointPath(HostInfoKind.MODEL_CAPABILITIES, "claude", false),
        )
        assertEquals(
            "/api/providers/fork-guide-page?v=1&lang=zh&provider=codex&tier=priority",
            HostInfoPage.endpointPath(HostInfoKind.FORK_GUIDE, "codex", false, "priority"),
        )
        assertThrows(IllegalArgumentException::class.java) {
            HostInfoPage.endpointPath(HostInfoKind.QUOTA_GUIDE, "pi", false)
        }
        assertThrows(IllegalArgumentException::class.java) {
            HostInfoPage.endpointPath(HostInfoKind.FORK_GUIDE, "agy", false)
        }
        assertThrows(IllegalArgumentException::class.java) {
            HostInfoPage.endpointPath(HostInfoKind.FORK_GUIDE, "codex", false, "fast")
        }
        assertThrows(IllegalArgumentException::class.java) {
            HostInfoPage.endpointPath(HostInfoKind.QUOTA_GUIDE, "codex", false, "priority")
        }
        assertThrows(IllegalArgumentException::class.java) {
            HostInfoPage.endpointPath(HostInfoKind.MODEL_CAPABILITIES, "../evil", false)
        }
    }

    @Test fun decodesContractSamplesAndRejectsLinksScriptsAndOversize() {
        val q = HostInfoPage.parse(quotaSample)
        assertTrue(q.html.contains("Codex 额度说明"))
        val c = HostInfoPage.parse(capSample)
        assertTrue(c.html.contains("Codex 模型能力详情"))
        val f = HostInfoPage.parse(forkSample)
        assertTrue(f.html.contains("Codex 会话分叉说明"))

        fun wrap(html: String, version: JsonPrimitive = JsonPrimitive(1)) =
            buildJsonObject { put("version", version); put("html", html) }.toString()

        for (bad in listOf(
            wrap(q.html, JsonPrimitive(2)),
            wrap(q.html, JsonPrimitive("1")),
            wrap("<style>p{}</style>plain text"),
            wrap(q.html + """<a href="https://model.invalid/pick/gpt-test">link</a>"""),
            wrap(q.html + "<script>alert(1)</script>"),
            wrap(q.html + "<input type=file>"),
            wrap(q.html + "<form></form>"),
            wrap(q.html + "<h1 onclick='x'>x</h1>"),
            wrap(q.html.replace("<style>", "<style>@IMPORT 'x';")),
            wrap(q.html.replace("<style>", "<style>p{background:Url (x)}")),
            wrap(q.html.replace("<style>", "<style>\\31")),
            wrap(q.html + "<section>".repeat(17) + "</section>".repeat(17)),
            wrap(q.html + "x".repeat(65536)),
            wrap(q.html + "<p>"),
        )) {
            assertThrows(IllegalArgumentException::class.java) { HostInfoPage.parse(bad) }
        }
    }

    @Test fun fetchRejectsRedirectsBadMimeAndOversizeChunkedResponses() {
        val http = OkHttpClient()
        MockWebServer().use { server ->
            server.start(InetAddress.getByName("127.0.0.1"), 0)
            val req = Request.Builder().url(server.url("/api/providers/quota-guide-page?v=1&lang=zh&provider=codex")).build()
            fun json() = MockResponse().setHeader("Content-Type", "application/json; charset=utf-8")
            server.enqueue(MockResponse().setResponseCode(302).setHeader("Location", "/other"))
            server.enqueue(MockResponse().setHeader("Content-Type", "text/html").setBody(quotaSample))
            server.enqueue(json().setChunkedBody(quotaSample + " ".repeat(65536), 1024))
            server.enqueue(json().setResponseCode(401))
            server.enqueue(json().setResponseCode(404))
            repeat(5) { assertThrows(IllegalArgumentException::class.java) { HostInfoPage.fetch(http, req) } }
            server.enqueue(json().setBody(quotaSample))
            assertTrue(HostInfoPage.fetch(http, req).html.contains("Codex 额度说明"))
            assertEquals(6, server.requestCount)
        }
    }
}
