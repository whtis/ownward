package ai.ownward.app.data

import kotlinx.coroutines.runBlocking
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Before
import org.junit.Test

/** 今日页 / 来源页的请求：路径与 body 逐字对 web（today/store.ts、sources/api.ts） */
class OwnwardClientTodayTest {
    private lateinit var server: MockWebServer
    private lateinit var client: OwnwardClient

    @Before fun setUp() { server = MockWebServer(); server.start(); client = OwnwardClient(server.url("/").toString(), "") }
    @After fun tearDown() = server.shutdown()

    private fun ok(body: String = """{"ok":true,"msg":"已处理"}""") = server.enqueue(MockResponse().setBody(body))
    private fun next(): Pair<String, String> = server.takeRequest().let { (it.method + " " + it.path) to it.body.readUtf8() }

    @Test fun `行动项状态与飞书发送的路径与 body`() = runBlocking {
        ok("""{"ok":true,"msg":"已暂缓"}""")
        client.setActionState("a1", "snoozed")
        assertEquals("POST /api/actions/state" to """{"id":"a1","state":"snoozed","snoozeMin":120}""", next())
        ok("""{"ok":true,"msg":"已发送"}""")
        client.larkSend("oc_1", "好的")
        assertEquals("POST /api/lark/send" to """{"chat_id":"oc_1","text":"好的"}""", next())
    }

    @Test fun `来源只读：飞书会话列表、消息；源没开时回的 ok false 折成异常`() = runBlocking {
        server.enqueue(MockResponse().setBody("""[{"chat_id":"oc_1","name":"张三","mode":"p2p","last_text":"hi","last_ts":1,"last_sender":"张三","unread":2}]"""))
        assertEquals(2, client.larkChats().single().unread)
        assertEquals("GET /api/lark/chats" to "", next())
        server.enqueue(MockResponse().setBody("""[{"id":"om_1","sender":"张三","ts":"1762243200000","text":"hi","mine":false}]"""))
        assertEquals("hi", client.larkMessages("oc_1").single().text)
        assertEquals("GET /api/lark/messages?chat_id=oc_1" to "", next())
        server.enqueue(MockResponse().setBody("""{"ok":false,"msg":"飞书未配置"}"""))
        val e = runCatching { client.larkChats() }.exceptionOrNull()
        assertEquals("飞书未配置", e?.message)
        next()
        server.enqueue(MockResponse().setBody("""[]"""))
        client.feed(50)
        assertEquals("GET /api/feed?limit=50" to "", next())
    }
}
