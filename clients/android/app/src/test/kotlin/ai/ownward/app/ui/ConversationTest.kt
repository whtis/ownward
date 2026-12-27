package ai.ownward.app.ui

import androidx.compose.ui.graphics.Color
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.text.font.FontWeight
import org.junit.Assert.*
import org.junit.Test
import ai.ownward.app.data.DevMsg
import ai.ownward.app.data.AssistantMsg
import ai.ownward.app.data.ShareAdminItem
import java.io.File
import kotlinx.serialization.json.*

class ConversationTest {
    private val url = "https://example.org/share/code/demo?ref=A%2FB&tab=1#code=DEMO42"
    private fun parse(s: String) = inline(s, Color.Gray, Color.Blue)
    @Test fun boldLinkInsideSentence() {
        val text = parse("已经做好了，**[点击体验新版抢票助手演练（v2）]($url)**。")
        assertEquals("已经做好了，点击体验新版抢票助手演练（v2）。", text.text)
        val link = text.getStringAnnotations("url", 0, text.length).single()
        assertEquals(url, link.item)
        assertTrue(text.spanStyles.any { it.item.fontWeight == FontWeight.Bold && it.start <= link.start && it.end >= link.end })
    }

    @Test fun inlineContextsAndLibraryUrls() {
        val path = "/library?tab=shares&id=42#code=A%2BB"
        val long = "https://example.org/" + "x".repeat(2500) + "(v2)?a=+&b=%2F#code=ABCDEF"
        val rich = inline("**开 [文档]($path) 和 [练习]($long)** `[$path]($url)` $url。", Color.Gray, Color.Blue, "https://lan")
        assertEquals(listOf("https://lan$path", long, url), rich.getStringAnnotations("url", 0, rich.length).map { it.item })
        val user = inline("**[资料]($url)**", Color.Gray, Color.Blue, plain = true)
        assertEquals("资料", user.text)
        assertEquals(url, user.getStringAnnotations("url", 0, user.length).single().item)
        assertTrue(parse("[危险](javascript:alert(1))").getStringAnnotations("url", 0, 1).isEmpty())
        val msg = AssistantMsg("1", "user", "请查看 **[演练资料]($long)**。")
        assertEquals("请查看 演练资料。", threadBriefTitle(AsThread("1", msg, emptyList(), "")))
        val item = ShareAdminItem(visibility = "passcode", url = url, previewPath = "/share/code/demo/?preview=1")
        assertEquals(url, shareDirectUrl(item))
        assertEquals("https://lan/share/code/demo/?preview=1#code=DEMO42", sharePreviewUrl(item, "https://lan"))
        assertEquals("https://lan$path", libraryUrl("http://localhost:4517$path", "https://lan"))
        assertEquals(url, libraryUrl(url, "https://lan"))
    }

    @Test fun captureUsesOnlyTheMostVisibleMessage() {
        val area = Rect(0f, 100f, 350f, 600f)
        val first = ShareLine("0", true, "first")
        val second = ShareLine("1", false, "second")
        val out = ShareLine("2", false, "offscreen") to Rect(0f, 600f, 350f, 1500f)
        assertNull(visibleShareLine(area, listOf(out)))
        val rows = listOf(first to Rect(0f, -900f, 350f, 130f), second to Rect(0f, 200f, 350f, 400f), out)
        assertEquals(second, visibleShareLine(area, rows))
    }

    @Test fun redactWebCases() {
        val f = File(System.getProperty("ownward.payloads"), "../../share-redact-cases.json")
        val cases = Json.parseToJsonElement(f.readText()).jsonObject
        for (row in cases.getValue("exact").jsonArray) {
            val pair = row.jsonArray
            assertEquals(pair[1].jsonPrimitive.content, redactShare(pair[0].jsonPrimitive.content))
        }
        val sentence = cases.getValue("sentence").jsonObject
        val result = redactShare(sentence.getValue("input").jsonPrimitive.content)
        sentence.getValue("mustHide").jsonArray.forEach { assertFalse(it.jsonPrimitive.content in result) }
        sentence.getValue("mustKeep").jsonArray.forEach { assertTrue(it.jsonPrimitive.content in result) }
    }

    @Test fun shareFiltersAndSnapshot() {
        val raw = "**[演练]($url)** 凭码访问 `DEMO42`。 [查看](/share/code/demo#code=aB%2B1) aB+1\n" +
            "访问码：QWERTY\n| 访问码 | abcd1234 |\npassword: \"correct horse battery\"\n口令 “hello world”\na || b"
        val clean = shareText(raw)
        assertTrue("演练" in clean && "a || b" in clean)
        listOf("DEMO42", "QWERTY", "/share/", "aB+1", "abcd1234", "battery", "world").forEach { assertFalse(clean, it in clean) }
        val lines = listOf(DevMsg("user", "问题\n\n[附件]\n- /Users/test/a.txt (10 KB)"),
            DevMsg("tool", "hidden"), DevMsg("thinking", "hidden"), DevMsg("system", "hidden"),
            DevMsg("assistant", raw)).mapIndexedNotNull { idx, msg -> msg.shareLine(idx) }
        val draft = shareDraft(lines, lines.last())!!
        assertEquals(listOf("问题", clean), draft.lines.map { it.text })
        assertEquals("4", draft.selected)
        assertNull(shareDraft(lines, lines.last().copy(text = "changed")))
        assertNull(shareDraft(lines + lines.last(), lines.last()))
        assertNull(shareDraft(emptyList(), lines.first()))
        val link = ShareLine("1", false, "**[资料](/share/code/demo#code=a(x)2)**。")
        val reply = ShareLine("2", true, "收到 a(x)2")
        assertEquals("收到 ••••", shareDraft(listOf(link, reply), reply)!!.lines.last().text)
    }
}
