package ai.ownward.app.data

import kotlinx.coroutines.runBlocking
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.SocketPolicy
import okio.Buffer
import org.junit.After
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.io.File
import java.net.SocketTimeoutException
import java.nio.file.Files
import java.security.MessageDigest

/**
 * 安卓自更新双源择优、GitHub 直链失败回退 daemon 与 SHA-256 完整性校验测试。
 */
class OwnwardClientUpdateTest {
    private lateinit var publicServer: MockWebServer
    private lateinit var daemonServer: MockWebServer
    private lateinit var tempDir: File

    @Before
    fun setUp() {
        publicServer = MockWebServer()
        daemonServer = MockWebServer()
        publicServer.start()
        daemonServer.start()
        tempDir = Files.createTempDirectory("ownward-update-test-").toFile()
    }

    @After
    fun tearDown() {
        publicServer.shutdown()
        daemonServer.shutdown()
        tempDir.deleteRecursively()
    }

    private fun newClient(token: String = "tok-secret", apkReadTimeoutMs: Long = 30_000L) = OwnwardClient(
        baseUrl = daemonServer.url("/").toString(),
        token = token,
        publicReleaseUrl = publicServer.url("/ownward/android.json").toString(),
        apkReadTimeoutMs = apkReadTimeoutMs,
    )

    private fun sha256Hex(bytes: ByteArray): String =
        MessageDigest.getInstance("SHA-256").digest(bytes).joinToString("") { "%02x".format(it) }

    @Test
    fun `Pages 滞后返回旧版 200 时不短路，自动选用 daemon 上更高的 versionCode`() = runBlocking {
        publicServer.enqueue(
            MockResponse().setBody(
                """{"ok":true,"versionName":"4.1.2","versionCode":202611303,"notes":"old","downloadUrl":"https://example.com/4.1.2.apk"}"""
            )
        )
        daemonServer.enqueue(
            MockResponse().setBody(
                """{"ok":true,"versionName":"4.2.1","versionCode":202612012,"notes":"new from daemon"}"""
            )
        )

        val release = newClient().appRelease()
        assertEquals("4.2.1", release.versionName)
        assertEquals(202612012, release.versionCode)
        assertEquals("", release.downloadUrl)
        assertTrue(release.daemonFallbackAvailable)

        val pubReq = publicServer.takeRequest()
        assertEquals("no-cache", pubReq.getHeader("Cache-Control"))
        val srvReq = daemonServer.takeRequest()
        assertEquals("/api/app/android", srvReq.path)
        assertEquals("Bearer tok-secret", srvReq.getHeader("Authorization"))
    }

    @Test
    fun `Pages 版本高于滞后的 daemon 时选用 Pages，且禁止下载回退到旧版 daemon APK`() = runBlocking {
        val dlUrl = publicServer.url("/releases/ownward-4.2.1.apk").toString()
        publicServer.enqueue(
            MockResponse().setBody(
                """{"ok":true,"versionName":"4.2.1","versionCode":202612012,"notes":"pages new","downloadUrl":"$dlUrl","sha256":"abc"}"""
            )
        )
        daemonServer.enqueue(
            MockResponse().setBody(
                """{"ok":true,"versionName":"4.1.2","versionCode":202611303,"notes":"daemon old"}"""
            )
        )

        val client = newClient()
        val release = client.appRelease()
        assertEquals("4.2.1", release.versionName)
        assertEquals(202612012, release.versionCode)
        assertEquals(dlUrl, release.downloadUrl)
        assertFalse(release.daemonFallbackAvailable)

        // 直链下载失败时绝不能拉取 daemon 上的旧版 APK（否则系统安装器报降级错误）
        publicServer.enqueue(MockResponse().setResponseCode(502).setBody("bad gateway"))
        val dest = File(tempDir, "update.apk")
        val err = runCatching {
            client.downloadApk(
                dest = dest,
                downloadUrl = release.downloadUrl,
                fallbackToDaemon = release.daemonFallbackAvailable,
                expectedSha256 = "",
            )
        }.exceptionOrNull()
        assertTrue(err is ApiException)
        assertFalse(dest.exists())
        // daemon 只收到过 1 次 /api/app/android，没有请求 /app/ownward.apk
        assertEquals(1, daemonServer.requestCount)
    }

    @Test
    fun `双源同版本时优先直链，直链失败自动带鉴权回退 daemon 并通过 SHA-256 校验`() = runBlocking {
        val apkBytes = "valid-signed-apk-4.2.1".toByteArray()
        val sha = sha256Hex(apkBytes)
        val dlUrl = publicServer.url("/releases/ownward-4.2.1.apk").toString()

        publicServer.enqueue(
            MockResponse().setBody(
                """{"ok":true,"versionName":"4.2.1","versionCode":202612012,"notes":"","downloadUrl":"$dlUrl","sha256":"$sha"}"""
            )
        )
        daemonServer.enqueue(
            MockResponse().setBody(
                """{"ok":true,"versionName":"4.2.1","versionCode":202612012,"notes":"daemon notes"}"""
            )
        )

        val client = newClient()
        val release = client.appRelease()
        assertEquals(202612012, release.versionCode)
        assertEquals("daemon notes", release.notes)
        assertEquals(dlUrl, release.downloadUrl)
        assertEquals(sha, release.sha256)
        assertTrue(release.daemonFallbackAvailable)

        // 模拟直链 503 失败，daemon 返回真实 APK
        publicServer.enqueue(MockResponse().setResponseCode(503))
        daemonServer.enqueue(MockResponse().setBody(Buffer().write(apkBytes)))

        val dest = File(tempDir, "ownward-update.apk")
        client.downloadApk(
            dest = dest,
            downloadUrl = release.downloadUrl,
            fallbackToDaemon = release.daemonFallbackAvailable,
            expectedSha256 = release.sha256,
        )
        assertArrayEquals(apkBytes, dest.readBytes())
        daemonServer.takeRequest() // 跳过第一次 /api/app/android
        val apkReq = daemonServer.takeRequest()
        assertEquals("/app/ownward.apk", apkReq.path)
        assertEquals("Bearer tok-secret", apkReq.getHeader("Authorization"))
    }

    @Test
    fun `任一源不可用时用另一源成功返回；双源均失败时抛出 daemon 的明确错误`() = runBlocking {
        // 1) Pages 500，daemon 200
        publicServer.enqueue(MockResponse().setResponseCode(500))
        daemonServer.enqueue(MockResponse().setBody("""{"ok":true,"versionName":"4.2.0","versionCode":202612011}"""))
        assertEquals(202612011, newClient().appRelease().versionCode)

        // 2) Pages 200，daemon 404 尚未发布
        publicServer.enqueue(MockResponse().setBody("""{"ok":true,"versionName":"4.2.0","versionCode":202612011}"""))
        daemonServer.enqueue(MockResponse().setResponseCode(404).setBody("""{"ok":false,"msg":"尚未发布安卓版本"}"""))
        assertEquals(202612011, newClient().appRelease().versionCode)

        // 3) 双源均失败：保留 daemon 的中文错误提示
        publicServer.enqueue(MockResponse().setResponseCode(502))
        daemonServer.enqueue(MockResponse().setResponseCode(401).setBody("""{"ok":false,"msg":"token 无效，请检查设置"}"""))
        val err = runCatching { newClient().appRelease() }.exceptionOrNull()
        assertEquals("token 无效，请检查设置", err?.message)
    }

    @Test
    fun `直链格式错误也能回退到同版本 daemon`() = runBlocking {
        val apk = "fallback".toByteArray()
        daemonServer.enqueue(MockResponse().setBody(Buffer().write(apk)))
        val dest = File(tempDir, "update.apk")
        newClient().downloadApk(dest, "bad-url", fallbackToDaemon = true, expectedSha256 = sha256Hex(apk))
        assertEquals(1, daemonServer.requestCount)
        assertArrayEquals(apk, dest.readBytes())
    }

    @Test
    fun `下载半途断流后丢弃半包并完整重试`() = runBlocking {
        val apk = ByteArray(65_536) { it.toByte() }
        val dest = File(tempDir, "update.apk")
        val progress = mutableListOf<Long>()
        publicServer.enqueue(
            MockResponse().setBody(Buffer().write(apk)).setSocketPolicy(SocketPolicy.DISCONNECT_DURING_RESPONSE_BODY)
        )
        publicServer.enqueue(MockResponse().setBody(Buffer().write(apk)))
        newClient().downloadApk(dest, publicServer.url("/update.apk").toString(), expectedSha256 = sha256Hex(apk)) {
            bytes, _ -> progress.add(bytes)
        }
        assertEquals(2, publicServer.requestCount)
        assertTrue(progress.first() in 1L until apk.size.toLong())
        assertTrue(progress.contains(0L))
        assertArrayEquals(apk, dest.readBytes())
        assertFalse(File(tempDir, "update.apk.part").exists())
    }

    @Test
    fun `单源读超时重试一次，成功后校验并清理临时文件`() = runBlocking {
        val apk = "checked apk".toByteArray()
        val dest = File(tempDir, "update.apk")
        val progress = mutableListOf<Long>()
        publicServer.enqueue(MockResponse().setSocketPolicy(SocketPolicy.NO_RESPONSE))
        publicServer.enqueue(MockResponse().setBody(Buffer().write(apk)))
        newClient(apkReadTimeoutMs = 500).downloadApk(
            dest, publicServer.url("/update.apk").toString(), expectedSha256 = sha256Hex(apk),
        ) { bytes, _ -> progress.add(bytes) }
        assertEquals(2, publicServer.requestCount)
        assertEquals(0, daemonServer.requestCount)
        assertEquals(0L, progress.first())
        assertEquals(apk.size.toLong(), progress.last())
        assertArrayEquals(apk, dest.readBytes())
        assertFalse(File(tempDir, "update.apk.part").exists())
    }

    @Test
    fun `连续超时后退出，不无限重试或留下半包`() = runBlocking {
        val dest = File(tempDir, "update.apk")
        repeat(2) { daemonServer.enqueue(MockResponse().setSocketPolicy(SocketPolicy.NO_RESPONSE)) }
        val failure = runCatching { newClient(apkReadTimeoutMs = 500).downloadApk(dest) }.exceptionOrNull()
        assertTrue(failure is SocketTimeoutException)
        assertEquals(2, daemonServer.requestCount)
        assertFalse(dest.exists())
        assertFalse(File(tempDir, "update.apk.part").exists())
    }

    @Test
    fun `下载 APK 的 SHA-256 不匹配时拒绝落盘并清理临时文件`() = runBlocking {
        val tampered = "corrupted-or-captive-portal-html".toByteArray()
        daemonServer.enqueue(MockResponse().setBody(Buffer().write(tampered)))

        val dest = File(tempDir, "ownward-update.apk")
        val err = runCatching {
            newClient().downloadApk(
                dest = dest,
                downloadUrl = null,
                fallbackToDaemon = false,
                expectedSha256 = "f".repeat(64),
            )
        }.exceptionOrNull()

        assertTrue(err?.message?.contains("SHA-256") == true)
        assertEquals(1, daemonServer.requestCount)
        assertFalse(dest.exists())
        assertFalse(File(tempDir, "ownward-update.apk.part").exists())
    }
}
