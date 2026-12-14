package ai.ownward.app.data

import ai.ownward.app.ui.DEFAULT_LIBRARY_TABS
import ai.ownward.app.ui.moveLibraryTabOrder
import ai.ownward.app.ui.normalizeLibraryTabOrder
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.encodeToString
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okio.Buffer
import org.junit.After
import org.junit.Assert.*
import org.junit.Before
import org.junit.Test
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.RandomAccessFile

class LibraryFilesTest {
    private val server = MockWebServer()
    private val source = File.createTempFile("library", ".bin")
    private lateinit var client: OwnwardClient
    private val chunk = 4 * 1024 * 1024
    private val root = "/api/library/files"
    private val id = "734a17e0-6294-47ad-a422-6d1e05f309e6"
    private val file = LibraryFile(id, "a.png", 3, 1796375571557L, "image/png")

    @Before fun start() {
        server.start()
        client = OwnwardClient(server.url("/").toString(), "test")
    }

    @After fun close() {
        client.close()
        server.shutdown()
        source.delete()
    }

    private fun receipt(job: LibraryUpload, offset: Long) {
        val file = LibraryFile(job.id, job.name, job.size, 1796375571557L, "")
        val final = if (offset == job.size) ""","file":${AppJson.encodeToString(file)}""" else ""
        server.enqueue(MockResponse().setBody("""{"ok":true,"offset":$offset$final}"""))
    }

    @Test fun upload100MiB() = runBlocking {
        RandomAccessFile(source, "rw").use { it.setLength(100L * 1024 * 1024) }
        server.bodyLimit = 0
        val job = LibraryUpload(source, "a +我.zip")
        repeat(25) { receipt(job, (it + 1L) * chunk) }
        val progress = mutableListOf<Float>()
        val saved = client.library.upload(job) { progress += it }
        assertEquals(saved.id, job.id)
        assertEquals(25, progress.size)
        assertEquals(1f, progress.last())
        repeat(25) { index ->
            val request = server.takeRequest()
            assertEquals("$root/${job.id}?offset=${index * chunk}", request.path)
            assertEquals("Bearer test", request.getHeader("Authorization"))
            assertEquals("a%20%2B%E6%88%91.zip", request.getHeader("X-File-Name"))
            assertEquals("104857600", request.getHeader("X-File-Size"))
            assertEquals("application/octet-stream", request.getHeader("Content-Type"))
            assertEquals(chunk.toLong(), request.bodySize)
        }
    }

    @Test fun retryKeepsOriginalBytesAndId() = runBlocking {
        val data = ByteArray(chunk + 3) { (it * 97).toByte() }
        source.writeBytes(data)
        val job = LibraryUpload(source, "x.pdf")
        receipt(job, chunk.toLong())
        server.enqueue(MockResponse().setResponseCode(507).setBody("""{"ok":false,"msg":"disk full"}"""))
        val failure = runCatching { client.library.upload(job) {} }.exceptionOrNull()
        assertEquals("disk full", failure?.message)
        assertEquals(chunk.toLong(), job.acknowledged)
        receipt(job, job.size)
        client.library.upload(job) {}
        val first = server.takeRequest()
        val second = server.takeRequest()
        val retry = server.takeRequest()
        assertEquals(second.path, retry.path)
        assertArrayEquals(data, first.body.readByteArray() + retry.body.readByteArray())
    }

    @Test fun expiredPartialRestartsAndMissingReceiptFails() = runBlocking {
        source.writeBytes(byteArrayOf(1, 2))
        val job = LibraryUpload(source, "x")
        job.acknowledged = 1L
        server.enqueue(MockResponse().setResponseCode(409))
        assertTrue(runCatching { client.library.upload(job) {} }.isFailure)
        assertEquals(0L, job.acknowledged)
        server.enqueue(MockResponse().setBody("""{"ok":true,"offset":2}"""))
        assertTrue(runCatching { client.library.upload(job) {} }.isFailure)
        assertEquals(0L, job.acknowledged)
    }

    @Test fun emptyFileIsPosted() = runBlocking {
        val job = LibraryUpload(source, "empty")
        receipt(job, 0)
        assertEquals(0L, client.library.upload(job) {}.size)
        assertEquals("0", server.takeRequest().getHeader("Content-Length"))
    }

    @Test fun listPreviewDownloadKeepAuthAndBytes() = runBlocking {
        server.enqueue(MockResponse().setBody("""{"ok":true,"files":[${AppJson.encodeToString(file)}]}"""))
        assertEquals(listOf(file), client.library.list())
        assertEquals("Bearer test", server.takeRequest().getHeader("Authorization"))
        val bytes = byteArrayOf(0, 42, -1)
        for (action in listOf("preview", "download")) {
            server.enqueue(MockResponse().setBody(Buffer().write(bytes)))
            val out = ByteArrayOutputStream()
            client.library.download(file, action == "preview") { out }
            assertArrayEquals(bytes, out.toByteArray())
            val request = server.takeRequest()
            assertEquals("$root/$id/$action", request.path)
            assertEquals("Bearer test", request.getHeader("Authorization"))
        }
    }

    @Test fun deniedTruncatedAndRedirectDoNotOpenDestination() = runBlocking {
        for (code in listOf(401, 403, 404, 302, 200)) {
            server.enqueue(MockResponse().setResponseCode(code).setHeader("Location", "/redirect").setBody("no"))
            var opened = false
            val result = runCatching { client.library.download(file, false) { opened = true; ByteArrayOutputStream() } }
            assertTrue(result.isFailure)
            assertFalse(opened)
        }
    }

    @Test fun customLibraryTabOrderNormalizesMovesAndPersistsViaVaultPrefs() = runBlocking {
        assertEquals(DEFAULT_LIBRARY_TABS, normalizeLibraryTabOrder(emptyList()))
        assertEquals(listOf("files", "notes", "shares"), normalizeLibraryTabOrder(listOf("files", "invalid", "files")))
        assertEquals(listOf("notes", "files", "shares"), moveLibraryTabOrder(DEFAULT_LIBRARY_TABS, "files", -1))
        assertEquals(listOf("files", "notes", "shares"), moveLibraryTabOrder(listOf("notes", "files", "shares"), "files", -1))
        assertEquals(listOf("files", "notes", "shares"), moveLibraryTabOrder(listOf("files", "notes", "shares"), "files", -1))

        server.enqueue(MockResponse().setBody("""{"ok":true,"recent":[],"pinned":[],"tabs":["files","shares","notes"]}"""))
        val res = client.vaultSaveTabs(listOf("files", "shares", "notes"))
        assertTrue(res.ok)
        assertEquals(listOf("files", "shares", "notes"), res.tabs)
        val req = server.takeRequest()
        assertEquals("/api/vault/prefs", req.path)
        assertEquals("""{"op":"tabs","tabs":["files","shares","notes"]}""", req.body.readUtf8())
    }
}
