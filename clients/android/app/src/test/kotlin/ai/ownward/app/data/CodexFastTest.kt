package ai.ownward.app.data

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.*
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.SocketPolicy
import org.junit.Assert.*
import org.junit.Test
import java.util.concurrent.TimeUnit

class CodexFastTest {
    private fun json(s: String) = AppJson.parseToJsonElement(s).jsonObject
    private fun catalog(pref: String = "auto", effective: String? = null, fast: String = "{}") = json("""{"codex":{
      "defaultModel":"sol","serviceTier":{"preference":"$pref","effective":${effective?.let { "\"$it\"" } ?: "null"},"cli":"priority","source":"cli"},
      "models":[{"slug":"sol","fast":$fast},{"slug":"unknown"},{"slug":"no","fast":null}]}}""")
    private fun snapshot(pref: String, digest: String = "one") = json("""{"sourceDigest":"$digest","effective":{"providers":{"codex":{"serviceTier":"$pref"}}}}""")

    @Test fun `目录能力与实际默认档位不混用`() {
        assertFalse(CodexFastState().canToggle("sol"))
        val unknown = parseCodexFast(catalog())
        assertFalse(unknown.on)
        assertTrue(unknown.canToggle("sol"))
        assertTrue(unknown.canToggle(""))
        assertFalse(unknown.canToggle("unknown"))
        assertFalse(unknown.canToggle("no"))
        assertTrue(parseCodexFast(catalog("auto", "priority")).on)
        assertTrue(parseCodexFast(catalog("priority", "priority", "null")).canToggle("sol"))
        assertEquals("priority", unknown.cli)
        assertEquals("cli", unknown.source)
    }

    @Test fun `真实API只提交一项且关闭CLI Fast明确写default`() = runBlocking {
        val server = MockWebServer(); server.start()
        val client = OwnwardClient(server.url("/").toString(), "")
        try {
            server.enqueue(MockResponse().setBody(catalog("auto", "priority").toString()))
            client.codexFast.refresh()
            assertTrue(client.codexFast.state.value.on)
            server.enqueue(MockResponse().setBody(snapshot("auto").toString()))
            server.enqueue(MockResponse().setBody(buildJsonObject {
                put("ok", true); put("snapshot", snapshot("default", "two"))
            }.toString()))
            assertNull(client.codexFast.toggle("sol"))
            assertFalse(client.codexFast.state.value.on)
            assertEquals("default", client.codexFast.state.value.preference)
            assertEquals("/api/providers/catalog", server.takeRequest().path)
            assertEquals("/api/settings/effective", server.takeRequest().path)
            val request = server.takeRequest()
            assertEquals("POST", request.method); assertEquals("/api/config", request.path)
            assertEquals(json("""{"sourceDigest":"one","patches":[{"op":"set","path":"/providers/codex/serviceTier","value":"default"}]}"""), json(request.body.readUtf8()))
        } finally { client.close(); server.shutdown() }
    }

    @Test fun `未知CLI默认可以明确开启且不改其他设置`() = runBlocking {
        var payload: JsonObject? = null
        val store = CodexFastStore({ catalog() }, { snapshot("auto") }, { body ->
            payload = body; buildJsonObject { put("ok", true); put("snapshot", snapshot("priority", "two")) }
        })
        store.refresh(); assertNull(store.toggle("sol"))
        assertTrue(store.state.value.on)
        assertEquals("priority", payload!!["patches"]!!.jsonArray.single().jsonObject["value"]!!.jsonPrimitive.content)
    }

    @Test fun `保存中所有Codex发送阻塞且连点只写一次`() = runBlocking {
        val gate = CompletableDeferred<Unit>(); var writes = 0
        val store = CodexFastStore({ catalog("default", "default") }, { snapshot("default") }, {
            writes++; gate.await(); buildJsonObject { put("snapshot", snapshot("priority")) }
        })
        store.refresh()
        val first = async(start = CoroutineStart.UNDISPATCHED) { store.toggle("sol") }
        assertTrue(store.state.value.blocksSend("codex"))
        assertTrue(store.state.value.blocksSend(null))
        assertTrue(store.state.value.blocksSend(""))
        assertFalse(store.state.value.blocksSend("claude"))
        assertFalse(store.state.value.on)
        assertFalse(store.state.value.canToggle("sol"))
        assertNull(store.toggle("sol")); assertEquals(1, writes)
        gate.complete(Unit); first.await()
        assertTrue(store.state.value.on); assertFalse(store.state.value.blocksSend("codex"))
    }

    @Test fun `写失败保留档位且冲突绝不重放`() = runBlocking {
        var writes = 0
        val store = CodexFastStore({ catalog("default", "default") }, { snapshot("default") }, {
            writes++; throw ApiException(409, "changed", "STALE_DIGEST")
        })
        store.refresh()
        assertEquals("changed", store.toggle("sol"))
        assertFalse(store.state.value.on); assertFalse(store.state.value.saving); assertEquals(1, writes)
    }

    @Test fun `读取发现外部更新不写配置`() = runBlocking {
        var writes = 0
        val store = CodexFastStore({ catalog("default", "default") }, { snapshot("priority") }, { writes++; snapshot("priority") })
        store.refresh(); assertNotNull(store.toggle("sol")); assertEquals(0, writes)
    }

    @Test fun `没有成功快照不会假成功`() = runBlocking {
        val store = CodexFastStore({ catalog("default", "default") }, { snapshot("default") }, { json("""{"ok":true}""") })
        store.refresh(); assertNotNull(store.toggle("sol")); assertFalse(store.state.value.on)
    }

    @Test fun `保存前旧目录回包不能覆盖新设置`() = runBlocking {
        val gate = CompletableDeferred<Unit>(); var reads = 0
        val store = CodexFastStore({
            reads++; if (reads == 2) gate.await(); catalog("default", "default")
        }, { snapshot("default") }, { buildJsonObject { put("snapshot", snapshot("priority")) } })
        store.refresh()
        val old = async(start = CoroutineStart.UNDISPATCHED) { store.refresh() }
        store.toggle("sol"); assertTrue(store.state.value.on)
        gate.complete(Unit); old.await(); assertTrue(store.state.value.on)
    }

    @Test fun `切换连接取消旧写入且不同客户端不共享状态`() = runBlocking {
        val gate = CompletableDeferred<Unit>(); var writes = 0
        val old = CodexFastStore({ catalog("default", "default") }, { gate.await(); snapshot("default") }, { writes++; snapshot("priority") })
        val next = CodexFastStore({ catalog("priority", "priority") }, { snapshot("priority") }, { snapshot("default") })
        old.refresh()
        val pending = async(start = CoroutineStart.UNDISPATCHED) { old.toggle("sol") }
        old.close(); next.refresh(); gate.complete(Unit); pending.await()
        assertEquals(0, writes); assertFalse(old.state.value.loaded); assertTrue(next.state.value.on)
    }

    @Test fun `配置接口错误使用服务端原因`() = runBlocking {
        val server = MockWebServer(); server.start()
        val client = OwnwardClient(server.url("/").toString(), "")
        try {
            server.enqueue(MockResponse().setResponseCode(422).setBody("""{"error":{"code":"VALIDATION_FAILED","message":"Fast unavailable"}}"""))
            val failure = runCatching { client.applyFastSettings(json("{}")) }.exceptionOrNull()
            assertEquals("Fast unavailable", failure?.message)
        } finally { client.close(); server.shutdown() }
    }

    @Test fun `离开页面只取消等待不取消已经提交的保存确认`() = runBlocking {
        val gate = CompletableDeferred<Unit>()
        val store = CodexFastStore({ catalog("default", "default") }, { snapshot("default") }, {
            gate.await(); buildJsonObject { put("snapshot", snapshot("priority")) }
        })
        try {
            store.refresh()
            val saving = store.startToggle("sol")
            assertTrue(store.state.value.saving)
            val page = async(start = CoroutineStart.UNDISPATCHED) { saving.await() }
            page.cancel(); page.join()
            assertTrue(store.state.value.saving)
            gate.complete(Unit); saving.await()
            assertTrue(store.state.value.on); assertFalse(store.state.value.saving)
        } finally { store.close() }
    }

    @Test fun `切页后保存失败仍保留错误直到展示完成`() = runBlocking {
        val gate = CompletableDeferred<Unit>()
        val store = CodexFastStore({ catalog("default", "default") }, { snapshot("default") }, {
            gate.await(); throw ApiException(409, "Fast changed elsewhere")
        })
        try {
            store.refresh()
            val saving = store.startToggle("sol")
            val page = async(start = CoroutineStart.UNDISPATCHED) { saving.await() }
            page.cancel(); page.join(); gate.complete(Unit); saving.await()
            assertFalse(store.state.value.on)
            assertEquals("Fast changed elsewhere", store.state.value.error)
            store.refresh()
            assertEquals("Fast changed elsewhere", store.state.value.error)
            store.dismissError("older error")
            assertNotNull(store.state.value.error)
            store.dismissError("Fast changed elsewhere")
            assertNull(store.state.value.error)
        } finally { store.close() }
    }

    @Test fun `关闭client取消已登记请求并拒绝后续配置写入`() = runBlocking {
        val server = MockWebServer(); server.start()
        val client = OwnwardClient(server.url("/").toString(), "")
        try {
            server.enqueue(MockResponse().setSocketPolicy(SocketPolicy.NO_RESPONSE))
            val pending = async(Dispatchers.IO) { runCatching { client.applyFastSettings(json("{}")) } }
            assertNotNull(server.takeRequest(5, TimeUnit.SECONDS))
            client.close()
            assertTrue(withTimeout(5_000) { pending.await() }.isFailure)
            assertTrue(runCatching { client.applyFastSettings(json("{}")) }.isFailure)
            assertNull(server.takeRequest(100, TimeUnit.MILLISECONDS))
        } finally { client.close(); server.shutdown() }
    }
}
