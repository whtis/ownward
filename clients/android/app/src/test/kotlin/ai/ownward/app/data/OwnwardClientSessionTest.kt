package ai.ownward.app.data

import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class OwnwardClientSessionTest {
    @Test fun `引用与本次正文和发送目标分开，重发和新话题不携带引用`() = runBlocking {
        MockWebServer().use { server ->
            server.start()
            val client = OwnwardClient(server.url("/").toString(), "tok")
            val quote = MessageQuote("q-1", "assistant", "/new")
            val text = "当时为何建议这个命令？"
            repeat(2) { server.enqueue(MockResponse().setBody("""{"ok":true}""")) }
            client.devSend("task", text, clientMutationId = "m", quote = quote)
            client.assistantSend(text, "m", threadId = "thread", quote = quote)
            for ((path, key, target) in listOf(Triple("dev", "id", "task"), Triple("assistant", "threadId", "thread"))) {
                val request = server.takeRequest()
                assertEquals("/api/$path/send", request.path)
                val body = AppJson.parseToJsonElement(request.body.readUtf8()).jsonObject
                assertEquals(setOf("text", key, "clientMutationId", "quote"), body.keys)
                assertEquals(target, body[key]?.jsonPrimitive?.content)
                assertEquals(text, body["text"]?.jsonPrimitive?.content)
                assertEquals("""{"messageId":"q-1","role":"assistant","text":"/new"}""", body["quote"].toString())
            }
            assertTrue(runCatching { client.assistantSend(text, quote = quote) }.exceptionOrNull() is IllegalArgumentException)
            assertTrue(runCatching { client.assistantSend(text, threadId = "thread", resendOf = "u", quote = quote) }.exceptionOrNull() is IllegalArgumentException)
            assertTrue(runCatching { client.devSend("task", " /clear", quote = quote) }.exceptionOrNull() is IllegalArgumentException)
            assertTrue(runCatching { client.devSend("task", " ", uploadScope = "file", quote = quote) }.exceptionOrNull() is IllegalArgumentException)
            assertEquals(2, server.requestCount)
        }
    }

    @Test fun `devMessagesIfChanged 支持 ETag 与 304 短路，devSend 带 uploadScope 与 clientMutationId`() = runBlocking {
        val server = MockWebServer()
        server.start()
        try {
            val client = OwnwardClient(server.url("/").toString(), "tok")
            server.enqueue(
                MockResponse()
                    .setResponseCode(200)
                    .setHeader("ETag", "W/\"abc-42\"")
                    .setBody("""{"messages":[{"role":"user","text":"hi"}],"turn":"idle","cwd":"/tmp/demo"}"""),
            )
            server.enqueue(MockResponse().setResponseCode(304).setHeader("ETag", "W/\"abc-42\""))
            server.enqueue(MockResponse().setResponseCode(200).setBody("""{"ok":true,"msg":"已发送"}"""))

            val r1 = client.devMessagesIfChanged("t1", tail = 400, etag = null)
            assertTrue(r1 is DevMessagesResult.Updated)
            val u1 = r1 as DevMessagesResult.Updated
            assertEquals("W/\"abc-42\"", u1.etag)
            assertEquals("/tmp/demo", u1.state.cwd)
            assertEquals(1, u1.state.messages.size)

            val r2 = client.devMessagesIfChanged("t1", tail = 400, etag = u1.etag)
            assertTrue(r2 is DevMessagesResult.NotModified)

            val req1 = server.takeRequest()
            assertEquals("/api/dev/messages?id=t1&tail=400", req1.path)
            assertEquals(null, req1.getHeader("If-None-Match"))
            val req2 = server.takeRequest()
            assertEquals("W/\"abc-42\"", req2.getHeader("If-None-Match"))

            client.devSend("t1", "hello", uploadScope = "draft-123", clientMutationId = "m-1")
            val req3 = server.takeRequest()
            assertEquals("/api/dev/send", req3.path)
            val body = req3.body.readUtf8()
            assertTrue(body.contains("\"uploadScope\":\"draft-123\""))
            assertTrue(body.contains("\"clientMutationId\":\"m-1\""))
        } finally {
            server.shutdown()
        }
    }

    @Test fun `vaultFile 兼容浮点 mtime，vaultSave 发送 content 与 baseMtime`() = runBlocking {
        val server = MockWebServer()
        server.start()
        try {
            val client = OwnwardClient(server.url("/").toString(), "tok")
            server.enqueue(
                MockResponse()
                    .setResponseCode(200)
                    .setBody("""{"ok":true,"text":"完成研发工作\n","mtime":1796375571557.461}"""),
            )
            server.enqueue(
                MockResponse()
                    .setResponseCode(200)
                    .setBody("""{"ok":true,"msg":"已保存","mtime":1796375571999.25}"""),
            )

            val file = client.vaultFile("/v/memory/goals.md")
            assertTrue(file.ok)
            assertEquals(1796375571557L, file.mtime)

            val saved = client.vaultSave("/v/memory/goals.md", "新正文", file.mtime)
            assertTrue(saved.ok)
            assertEquals(1796375571999L, saved.mtime)

            val req1 = server.takeRequest()
            assertTrue(req1.path!!.startsWith("/api/vault/file?path="))
            val req2 = server.takeRequest()
            assertEquals("/api/vault/save", req2.path)
            val body = req2.body.readUtf8()
            assertTrue(body.contains("\"content\":\"新正文\""))
            assertTrue(body.contains("\"baseMtime\":1796375571557"))
        } finally {
            server.shutdown()
        }
    }
}
