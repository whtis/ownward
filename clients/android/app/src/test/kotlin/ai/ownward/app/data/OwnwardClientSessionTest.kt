package ai.ownward.app.data

import kotlinx.coroutines.runBlocking
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class OwnwardClientSessionTest {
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
}
