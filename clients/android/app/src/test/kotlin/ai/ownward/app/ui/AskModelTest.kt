package ai.ownward.app.ui

import ai.ownward.app.data.AppJson
import ai.ownward.app.data.AskUserAnswer
import ai.ownward.app.data.AskUserOption
import ai.ownward.app.data.AskUserPick
import ai.ownward.app.data.AskUserQuestion
import ai.ownward.app.data.AssistantAskUser
import ai.ownward.app.data.AssistantState
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

// 共享预期表：与 web/src/assistant/ask-model.test.ts 一一对应（同一张卡、同一组期望；SELF.md 规则 12）。
private fun o(label: String, recommended: Boolean = false) = AskUserOption(label, "$label 的说明", recommended)
private val CARD = AssistantAskUser(id = "ask-1", modelInput = true, questions = listOf(
    AskUserQuestion("q1", "改动范围多大？", options = listOf(o("只改网页", true), o("三端一起"))),
    AskUserQuestion("q2", "怎么上线？", multiSelect = true, options = listOf(o("预发布", true), o("直接上生产"), o("先不上", true))),
    AskUserQuestion("q3", "要不要补测试？", options = listOf(o("要"), o("不要"))),
))

class AskModelTest {
    @Test fun `一开始选上推荐项；没推荐的题空着`() {
        assertEquals(mapOf("q1" to listOf("只改网页"), "q2" to listOf("预发布", "先不上"), "q3" to emptyList()), askInitialPicks(CARD))
    }

    @Test fun `单选点谁换成谁；多选开关、按卡上的顺序排`() {
        val (q1, q2) = CARD.questions
        assertEquals(listOf("三端一起"), askToggle(q1, listOf("只改网页"), "三端一起"))
        assertEquals(listOf("预发布", "先不上"), askToggle(q2, listOf("先不上"), "预发布"))
        assertEquals(listOf("先不上"), askToggle(q2, listOf("预发布", "先不上"), "预发布"))
    }

    @Test fun `每题都选了才能提交；提交只带选了的题`() {
        val picks = askInitialPicks(CARD)
        assertFalse(askComplete(CARD, picks))
        assertTrue(askComplete(CARD, picks + ("q3" to listOf("要"))))
        assertEquals(listOf(AskUserPick("q1", listOf("只改网页")), AskUserPick("q2", listOf("预发布", "先不上"))), askPickList(CARD, picks))
    }

    @Test fun `发给主助手的那句：编号「问题 → 选择」，没选的写按默认`() {
        assertEquals(
            "我的选择：\n1. 改动范围多大？ → 三端一起\n2. 怎么上线？ → 预发布、先不上\n3. 要不要补测试？ → 没选，按默认",
            askAnswerText(CARD, listOf(AskUserPick("q1", listOf("三端一起")), AskUserPick("q2", listOf("预发布", "先不上")))),
        )
        assertTrue(askAnswerText(CARD, listOf(AskUserPick("q2", listOf("预发布", "先不上"))), ", ").contains("预发布, 先不上"))
    }

    // 以下是移动端加的列：答过的卡按服务端 answer 画、提交 body 与 web AssistantView answer 逐字一致
    @Test fun `答过的卡显示服务端投影的选择，没答的显示本地选的`() {
        val local = askInitialPicks(CARD)
        assertEquals(local, askShownPicks(CARD, local))
        val answered = CARD.copy(answer = AskUserAnswer("u8", "2026-11-04T12:00:00.000Z", listOf(AskUserPick("q1", listOf("三端一起")))))
        assertEquals(mapOf("q1" to listOf("三端一起")), askShownPicks(answered, local))
        assertEquals(emptyList<String>(), askShownPicks(answered, local)["q3"].orEmpty())   // 没选的题：卡上写「没选，按默认」
    }

    @Test fun `提交的 body：text clientMutationId answers（askId picks）`() {
        assertEquals(
            """{"text":"我的选择：\n1. 范围 → 只改网页","clientMutationId":"m-1","answers":{"askId":"ask-1","picks":[{"id":"q1","labels":["只改网页"]},{"id":"q2","labels":["预发布","先不上"]}]}}""",
            assistantAnswerBody("我的选择：\n1. 范围 → 只改网页", "m-1", "ask-1", listOf(AskUserPick("q1", listOf("只改网页")), AskUserPick("q2", listOf("预发布", "先不上")))).toString(),
        )
    }

    @Test fun `同一张卡没回包重点复用 clientMutationId，成功后换新的`() {
        val a = AskMutationIds.take("ask-x")
        assertEquals(a, AskMutationIds.take("ask-x"))
        assertTrue(a != AskMutationIds.take("ask-y"))
        AskMutationIds.done("ask-x")
        assertTrue(a != AskMutationIds.take("ask-x"))
    }

    @Test fun `解码：answer 与 recommended multiSelect 缺省`() {
        val st = AppJson.decodeFromString<AssistantState>("""{"messages":[{"id":"a","role":"assistant","text":"兜底","ts":"2026-11-04T12:00:00.000Z",
            "askUser":{"id":"ask-1","modelInput":true,"questions":[{"id":"q1","question":"范围？","options":[{"label":"a","description":"x"}]}],
            "answer":{"msgId":"u8","ts":"2026-11-04T12:01:00.000Z","picks":[{"id":"q1","labels":["a"]}]}}}]}""")
        val card = st.messages[0].askUser!!
        assertFalse(card.questions[0].multiSelect)
        assertFalse(card.questions[0].options[0].recommended)
        assertEquals(null, card.questions[0].header)
        assertEquals(listOf(AskUserPick("q1", listOf("a"))), card.answer?.picks)
    }

    @Test fun `选了一半的卡滚出屏幕再回来：选择还在；提交成功后记已提交、不再留草稿`() {
        val id = "ask-draft-" + System.nanoTime()
        assertEquals(null, AskDrafts.picks(id))
        AskDrafts.setPicks(id, mapOf("q1" to listOf("b")))
        assertEquals(mapOf("q1" to listOf("b")), AskDrafts.picks(id))
        assertFalse(AskDrafts.isSent(id))
        AskDrafts.markSent(id)
        assertTrue(AskDrafts.isSent(id))
        assertEquals(null, AskDrafts.picks(id))
    }
}
