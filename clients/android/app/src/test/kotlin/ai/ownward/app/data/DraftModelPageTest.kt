package ai.ownward.app.data

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.net.InetAddress
import java.util.concurrent.TimeUnit

class DraftModelPageTest {
    private val models = listOf("gpt-test", "gpt-mini")
    private val sample = File(System.getProperty("ownward.payloads"), "draft_model_page.json").readText()
    private val pick = "https://model.invalid/pick/gpt-mini"

    @Test fun currentHostOnly() {
        assertTrue(canLoadDraftModelPage("https://paired.example:4517", "test"))
        assertFalse(canLoadDraftModelPage("https://paired.example", " "))
        for (base in listOf("http://paired.example", "file:///tmp", "https://paired.example/new",
            "https://u@paired.example", "https://paired.example?x", "https://paired.example#x",
            "https://paired.example:65536", "http://127.0.0.1:1234")) {
            assertFalse(base, canLoadDraftModelPage(base, "test"))
        }
        val unpaired = OwnwardClient("https://paired.example", "test")
        assertFalse(unpaired.allowsDraftModelPage)
        unpaired.close()
        val client = OwnwardClient("https://paired.example", "test", pairedProfile = true)
        assertTrue(client.allowsDraftModelPage)
        client.close()
        assertFalse(client.allowsDraftModelPage)
    }

    @Test fun pairingAndCatalogRejectRedirectsMalformedStateAndLateResponses() = runBlocking {
        MockWebServer().use { server ->
            server.start(InetAddress.getByName("127.0.0.1"), 0)
            val client = OwnwardClient(server.url("/").toString(), "test", pairedProfile = true)
            try {
                server.enqueue(MockResponse().setResponseCode(302).setHeader("Location", "/substitute"))
                server.enqueue(MockResponse().setResponseCode(307).setHeader("Location", "/different"))
                server.enqueue(MockResponse().setResponseCode(206).setBody("""{"pid":2,"now":"2026-12-30T00:00:00Z"}"""))
                server.enqueue(MockResponse().setBody("{}"))
                server.enqueue(MockResponse().setBody("""{"pid":1}"""))
                server.enqueue(MockResponse().setBody("""{"pid":2,"now":"2026-12-30T00:00:00Z"}"""))
                assertTrue(runCatching { client.state() }.isFailure)
                assertTrue(runCatching { client.providerCatalogRaw() }.isFailure)
                repeat(3) { assertTrue(runCatching { client.state() }.isFailure) }
                assertEquals(2L, client.state().pid)
                for (path in listOf("state", "providers/catalog", "state", "state", "state", "state")) {
                    val sent = requireNotNull(server.takeRequest(5, TimeUnit.SECONDS))
                    assertEquals("/api/$path", sent.path)
                    assertEquals("Bearer test", sent.getHeader("Authorization"))
                }

                server.enqueue(MockResponse().setBodyDelay(1, TimeUnit.SECONDS).setBody("{}"))
                val late = async(Dispatchers.IO) { runCatching { client.providerCatalogRaw() } }
                requireNotNull(server.takeRequest(5, TimeUnit.SECONDS))
                client.close()
                assertTrue(late.await().isFailure)
                assertTrue(runCatching { client.state() }.isFailure)
                assertEquals(7, server.requestCount)
            } finally {
                client.close()
            }
        }
    }

    @Test fun onlyMainFrameTapOnExactOption() {
        val page = DraftModelPage.parse(sample, models)
        assertEquals("gpt-mini", page.pick(pick, true, true))
        assertNull(page.pick(pick, true, false))
        assertNull(page.pick(pick, false, true))
        for (url in listOf("$pick?x", "$pick#", "$pick/", pick.replace("https:", "http:"),
            pick.replace("invalid", "invalid.evil"), pick.replace("-mini", "-stale"),
            "https://user@model.invalid/pick/gpt-mini", "javascript:alert(1)", "content://test", "file:///tmp")) {
            assertNull(url, page.pick(url, true, true))
        }
    }

    @Test fun rejectUnknownVersionInvalidMarkupAndStaleCatalog() {
        fun page(html: String, version: JsonPrimitive = JsonPrimitive(1)) =
            buildJsonObject { put("version", version); put("html", html) }.toString()
        val valid = DraftModelPage.parse(sample, models).html
        for (raw in listOf(page(valid, JsonPrimitive(2)), page(valid, JsonPrimitive("1")),
            page(valid.replace("gpt-mini", "unknown")), page(valid.dropLast(1)), page(valid + "<p>"),
            page(valid + "x".repeat(65536)), page(valid.substringBefore("<main>")),
            page(valid.replace("<style>", "<style>@IMPORT 'x';")),
            page(valid.replace("<style>", "<style>a{background:Url (x)}")),
            page(valid.replace("<style>", "<style>\\31")),
            page(valid + "<section>".repeat(17) + "</section>".repeat(17)),
            page(valid + "<a href=\"$pick\"><a href=\"$pick\">a</a></a>"))) {
            assertThrows(IllegalArgumentException::class.java) { DraftModelPage.parse(raw, models) }
        }
        for (extra in listOf("<input type=file>", "<form></form>", "<h1 onclick='x'>x</h1>", "<iframe></iframe>",
            "<meta http-equiv=refresh>", "<img src='file:///tmp'>", "<a href=\"$pick?x\">X</a>", "<script></script>")) {
            assertThrows(IllegalArgumentException::class.java) { DraftModelPage.parse(page(valid + extra), models) }
        }
    }

    @Test fun freshReadNeverFollowsRedirectsAndBoundsChunkedResponses() {
        val http = OkHttpClient()
        MockWebServer().use { server ->
            server.start(InetAddress.getByName("127.0.0.1"), 0)
            val request = Request.Builder().url(server.url("/api/providers/draft-model-page?v=1&lang=zh")).build()
            fun fetch() = DraftModelPage.fetch(http, request, models)
            fun json() = MockResponse().setHeader("Content-Type", "application/json; charset=utf-8")
            server.enqueue(MockResponse().setResponseCode(302).setHeader("Location", "/different"))
            server.enqueue(MockResponse().setHeader("Content-Type", "text/html").setBody(sample))
            server.enqueue(json().setChunkedBody(sample + " ".repeat(65536), 1024))
            server.enqueue(json().setResponseCode(401))
            server.enqueue(json().setResponseCode(404))
            repeat(5) { assertThrows(IllegalArgumentException::class.java) { fetch() } }
            assertEquals(5, server.requestCount)
            for (rev in listOf("0", "1", "2", "0")) {
                server.enqueue(json().setBody(sample.replace("<h1>", "<h1>$rev")))
                assertTrue(fetch().html.contains("<h1>$rev"))
            }
            assertEquals(9, server.requestCount)
        }
    }
}
