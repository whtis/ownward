package ai.ownward.app.ui

import ai.ownward.app.data.AssistantMsg
import ai.ownward.app.data.DevMsg
import ai.ownward.app.data.MessageQuote
import androidx.compose.ui.platform.ClipboardManager
import androidx.compose.ui.text.AnnotatedString
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class QuoteReplyTest {
    @Test fun `同一个话题只能带一条正文或选区，不嵌套之前的引用`() {
        val earlier = MessageQuote("original", "assistant", "第一句")
        val source = AssistantMsg(id = "m1", role = "user", text = " 早先的决定\n", quote = earlier).quoteSource()!!
        val whole = source.draft("thread")!!
        assertEquals(MessageQuote("m1", "user", "早先的决定"), whole.quote)
        assertEquals("决定", source.draft("thread", "决定")!!.quote.text)
        assertNull(source.draft("thread", "  "))
        assertTrue(whole.allowsReply("这里是什么意思？", "thread"))
        assertFalse(whole.allowsReply("这里是什么意思？", "other"))
        assertFalse(whole.allowsReply("这里是什么意思？", null))
        for (text in listOf("", "  ", " /new ", "/clear", "/btw 问", "/model model-id")) {
            assertFalse(whole.allowsReply(text, "thread"))
        }
        assertTrue(whole.allowsReply("/ 是什么意思？", "thread"))
        assertTrue(earlier.copy(text = "/clear").draft("thread")!!.allowsReply("什么意思？", "thread"))
    }

    @Test fun `正文要有来源标识，不用窗口下标，不收工具或分隔线`() {
        val msg = DevMsg("assistant", "解释")
        assertNull(msg.quoteSource())
        assertNull(msg.copy(role = "tool", quoteId = "q").quoteSource())
        assertNull(msg.copy(role = "system", quoteId = "q").quoteSource())
        assertEquals(MessageQuote("q", "assistant", "解释"), msg.copy(quoteId = "q").quoteSource())
        val main = AssistantMsg(id = "m", role = "assistant", text = "答复")
        assertNull(main.copy(id = "").quoteSource())
        assertNull(main.copy(divider = true).quoteSource())
        assertNull(main.copy(error = true).quoteSource())
        assertNull(main.copy(text = "  ").quoteSource())
        assertNull(main.copy(role = "tool").quoteSource())
        assertNull(main.quoteSource()!!.draft(""))
    }

    @Test fun `UTF16 上限保留完整表情，选字在截取前进行`() {
        val prefix = "甲".repeat(3999)
        val source = MessageQuote("m", "assistant", prefix + "🦊末尾")
        val draft = source.draft("thread")!!
        assertTrue(draft.truncated)
        assertEquals(prefix, draft.quote.text)
        val exact = source.copy(text = prefix + "乙").draft("thread")!!
        assertFalse(exact.truncated)
        assertEquals(4000, exact.quote.text.length)
        assertEquals("🦊末尾", source.draft("thread", "🦊末尾")!!.quote.text)
    }

    @Test fun `引用选区不读写系统剪贴板，随后复制保持原行为`() {
        var value = "个人剪贴板"
        val clipboard = QuoteClipboard(object : ClipboardManager {
            override fun getText(): AnnotatedString = error("不该读取系统剪贴板")
            override fun setText(annotatedString: AnnotatedString) { value = annotatedString.text }
        })
        var selected = ""
        val copy = { clipboard.setText(AnnotatedString("成本增加")) }
        clipboard.quote(copy) { selected = it }
        assertEquals("成本增加", selected)
        assertEquals("个人剪贴板", value)
        runCatching { clipboard.quote({ error("选区已消失") }) { selected = it } }
        copy()
        assertEquals("成本增加", value)
    }
}
