package ai.ownward.app.ui

import ai.ownward.app.data.AppJson
import ai.ownward.app.data.DevMsg
import ai.ownward.app.data.WorkItemDetailLite
import ai.ownward.app.data.WorkThreadMsg
import org.junit.Assert.assertEquals
import org.junit.Test

// 一件事页的头部、结论正文和过程分轮
class ItemModelTest {
    // GET /api/work/items/:id 的真实形状（src/work-item.ts workItemView，字段删减过）
    private val DETAIL = """{"ok":true,"card":{"id":"t1","kind":"task","title":"修登录","who":{"roleName":"ERP Owner","project":"erp"},"column":"done","startedAt":"2026-11-04T10:00:00.000Z"},
      "ask":"修登录","report":"","thread":null,"item":{"id":"t1","title":"修登录","roleName":"ERP Owner","project":"erp","status":"done","startedAt":"2026-11-04T10:00:00.000Z","pending":0,"turn":"idle","final":"改好了"}}"""

    @Test fun `用时与头部第二行`() {
        assertEquals("", durationText(999))
        assertEquals("30 秒", durationText(30_000))
        assertEquals("10 分钟", durationText(600_000))
        assertEquals("1 小时 30 分", durationText(5_400_000))
        val d = AppJson.decodeFromString<WorkItemDetailLite>(DETAIL)
        assertEquals("ERP Owner · t1 · 11/04 18:00", itemHeadSub(d.card, "t1", d.item?.startedAt, "Asia/Shanghai"))
        assertEquals("t1", itemHeadSub(null, "t1", null, null))
        assertEquals("t1#2", itemCardId("t1", 2))
        assertEquals("t1", itemCardId("t1", null))
        assertEquals("答", threadAnswer(listOf(WorkThreadMsg("user", "问"), WorkThreadMsg("assistant", "答"), WorkThreadMsg("assistant", " "))))
    }

    private fun u(t: String) = DevMsg("user", t)
    private fun a(t: String) = DevMsg("assistant", t)
    private fun tool(n: String) = DevMsg("tool", "x", n)

    @Test fun `过程页一次一轮：user 切轮，第一问之前的单独一轮，拼回去就是原列表`() {
        val msgs = listOf(DevMsg("system", "角色", "role"), u("q1"), tool("Read"), tool("Edit"), tool("⚠️ Bash"), a("好了"), u("q2"), a("嗯"), u("q3"))
        val turns = splitTurns(msgs)
        assertEquals(listOf(0, 1, 6, 8), turns.map { it.from })
        assertEquals(listOf(0, 1, 2, 3), turns.map { it.n })
        assertEquals(listOf(null, "q1", "q2", "q3"), turns.map { it.user?.text })
        assertEquals(listOf(1, 4, 1, 0), turns.map { it.msgs.size })
        assertEquals(listOf(0, 1, 0, 0), turns.map { it.errors })
        assertEquals(msgs, turns.flatMap { listOfNotNull(it.user) + it.msgs })
        // 折叠沿用 foldToolRuns，下标平移成全量里的位置（key 唯一）；出错的组可以被认出来默认展开
        val f = turnFeed(turns[1], offset = 100)
        assertEquals(listOf(102, 105), f.map { it.index })
        assertEquals(1, feedErrors(f[0]))
        assertEquals(0, feedErrors(f[1]))
        assertEquals(emptyList<Turn>(), splitTurns(emptyList()))
    }

    @Test fun `结论正文：截断的 report 不盖住完整的 item final，保留状态型短 report`() {
        val full = "A".repeat(4000) + "\n第二段完整结论" + "B".repeat(3000)
        // 1) assistant clipPayloadText 4000 字截断尾巴 → 改用完整 final
        val clipped4k = "A".repeat(4000) + "\n…（原文共 6000 字，已完整交给角色，这里只显示开头）"
        assertEquals(full, conclusionText(clipped4k, full))
        // 2) command-report 6000 字纯前缀截断 → 改用完整 final
        assertEquals(full, conclusionText(full.take(6000), full))
        // 3) 剥离 final 末尾的「值得记住的」段落，不泄漏内部笔记
        val fullWithMemo = full + "\n\n## 值得记住的\n- 内部条目"
        assertEquals(full, conclusionText(clipped4k, fullWithMemo))
        // 4) 短正文完全一致时也剥离「值得记住的」
        assertEquals("已修复", conclusionText("已修复", "已修复\n## 值得记住的\n- 内部"))
        // 5) report 为空时退回 final
        assertEquals(full, conclusionText("", full))
        // 6) report 不是 final 的前缀（如中断/失败说明）→ 保留 report
        assertEquals("这一轮被人停掉了，没有结论。", conclusionText("这一轮被人停掉了，没有结论。", "中途旁白内容"))
    }
}
