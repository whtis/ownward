package ai.ownward.app.data

import ai.ownward.app.ui.sendStagedDraft
import kotlinx.coroutines.runBlocking
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Before
import org.junit.Test

/** 今日页 / 来源页的请求：路径与 body 逐字对 web（today/ActionCard.tsx、today/store.ts、sources/api.ts） */
class OwnwardClientTodayTest {
    private lateinit var server: MockWebServer
    private lateinit var client: OwnwardClient

    @Before fun setUp() { server = MockWebServer(); server.start(); client = OwnwardClient(server.url("/").toString(), "") }
    @After fun tearDown() = server.shutdown()

    private fun ok(body: String = """{"ok":true,"msg":"已发送"}""") = server.enqueue(MockResponse().setBody(body))
    private fun next(): Pair<String, String> = server.takeRequest().let { (it.method + " " + it.path) to it.body.readUtf8() }

    private val larkAction = Action(id = "other:1", kind = "reply", source = "lark", ref = ActionRef(chat_id = "oc_1"), stage = ActionStage("ready", "reply_draft", "好的"))

    @Test fun `飞书草稿：发送 → 反馈 → 非 lark id 补 resolved`() = runBlocking {
        ok(); ok("""{"ok":true}"""); ok("""{"ok":true,"msg":"已处理"}""")
        assertNull(sendStagedDraft(client, larkAction, "reply_draft", "好的", " 好的，明天 \n"))
        assertEquals("POST /api/lark/send" to """{"chat_id":"oc_1","text":"好的，明天"}""", next())
        assertEquals("POST /api/actions/stage/feedback" to """{"id":"other:1","outcome":"edited"}""", next())
        assertEquals("POST /api/actions/state" to """{"id":"other:1","state":"resolved"}""", next())
    }

    @Test fun `lark 开头的行动项发完不补 resolved（服务端 send 自己收）；原样发是 sent_as_is`() = runBlocking {
        ok(); ok("""{"ok":true}""")
        assertNull(sendStagedDraft(client, larkAction.copy(id = "lark:oc_1"), "reply_draft", "好的", "好的"))
        assertEquals("POST /api/lark/send" to """{"chat_id":"oc_1","text":"好的"}""", next())
        assertEquals("POST /api/actions/stage/feedback" to """{"id":"lark:oc_1","outcome":"sent_as_is"}""", next())
        assertEquals(2, server.requestCount)
    }

    @Test fun `Gmail 草稿：回信带账号，发完 resolved`() = runBlocking {
        ok("""{"ok":true,"msg":"已回复"}"""); ok("""{"ok":true}"""); ok()
        val a = Action(id = "gmail:abc", kind = "reply", source = "gmail", ref = ActionRef(mail_id = "me@x.com:abc"))
        assertNull(sendStagedDraft(client, a, "reply_draft", "收到", "收到"))
        assertEquals("POST /api/gmail/reply" to """{"id":"abc","text":"收到","account":"me@x.com"}""", next())
        assertEquals("POST /api/actions/stage/feedback" to """{"id":"gmail:abc","outcome":"sent_as_is"}""", next())
        assertEquals("POST /api/actions/state" to """{"id":"gmail:abc","state":"resolved"}""", next())
    }

    @Test fun `发送失败如实显示服务端 msg，不记反馈不收卡`() = runBlocking {
        server.enqueue(MockResponse().setResponseCode(500).setBody("""{"ok":false,"msg":"lark-cli 未登录"}"""))
        assertEquals("lark-cli 未登录", sendStagedDraft(client, larkAction, "reply_draft", "好的", "好的"))
        assertEquals(1, server.requestCount)
        // ok:false 但 HTTP 200 也算失败
        server.enqueue(MockResponse().setBody("""{"ok":false,"msg":"缺参数"}"""))
        assertEquals("缺参数", sendStagedDraft(client, larkAction, "reply_draft", "好的", "好的"))
        assertEquals(2, server.requestCount)
    }

    @Test fun `不能发的不发请求：缺会话 id、空正文、review_brief 只复制`() = runBlocking {
        assertEquals("缺会话 id，无法直接发送", sendStagedDraft(client, larkAction.copy(ref = ActionRef()), "reply_draft", "x", "x"))
        assertEquals("回复内容为空", sendStagedDraft(client, larkAction, "reply_draft", "x", "  \n"))
        assertEquals("这份草稿只能复制，不能直接发送", sendStagedDraft(client, larkAction, "review_brief", "x", "x"))
        assertEquals(0, server.requestCount)
    }

    @Test fun `草稿正文、行动项状态的路径与 body`() = runBlocking {
        server.enqueue(MockResponse().setBody("""{"actionId":"lark:oc 1","kind":"reply_draft","body":"好的","caveats":["c"],"basis":[{"label":"张三 10:00"}],"createdAt":""}"""))
        assertEquals("好的", client.actionStage("lark:oc 1").body)
        assertEquals("GET /api/actions/stage?id=lark%3Aoc+1" to "", next())
        ok("""{"ok":true,"msg":"已暂缓"}""")
        client.setActionState("a1", "snoozed")
        assertEquals("POST /api/actions/state" to """{"id":"a1","state":"snoozed","snoozeMin":120}""", next())
        ok("""{"ok":true}""")
        client.stageFeedback("a1", "discarded")
        assertEquals("POST /api/actions/stage/feedback" to """{"id":"a1","outcome":"discarded"}""", next())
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
