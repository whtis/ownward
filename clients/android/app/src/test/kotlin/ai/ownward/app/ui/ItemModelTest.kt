package ai.ownward.app.ui

import ai.ownward.app.data.AppJson
import ai.ownward.app.data.DevMsg
import ai.ownward.app.data.WorkItemDetailLite
import ai.ownward.app.data.WorkThreadMsg
import kotlinx.serialization.json.JsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

// 一件事页：结论的产物 / 总览（web ConclusionView 同口径）、过程页一次一轮的切法
class ItemModelTest {
    private fun obj(s: String) = AppJson.parseToJsonElement(s) as JsonObject

    // GET /api/work/items/:id 的真实形状（src/work-item.ts workItemView，字段删减过）
    private val DETAIL = """{"ok":true,"card":{"id":"t1","kind":"task","title":"修登录","who":{"roleName":"ERP Owner","project":"erp"},"column":"done","startedAt":"2026-11-04T10:00:00.000Z"},
      "ask":"修登录","report":"","thread":null,"item":{"id":"t1","title":"修登录","roleName":"ERP Owner","project":"erp","status":"done","startedAt":"2026-11-04T10:00:00.000Z","pending":0,"turn":"idle","final":"改好了",
      "pipeline":{"status":"done","route":"code","prUrl":"https://github.com/o/r/pull/7","base":"master","integrated":true,"released":false,"release":{"reached":[],"releasedWhen":["master","prod"]},
        "nodes":[{"stage":"plan","label":"方案","state":"done"},{"stage":"implement","label":"实现","state":"done"},{"stage":"test","label":"自测","state":"done"},{"stage":"review","label":"评审","state":"done","n":2}],
        "runs":[
          {"stage":"plan","label":"方案","n":1,"model":"opus","startedAt":"2026-11-04T10:00:00.000Z","endedAt":"2026-11-04T10:02:00.000Z","outcome":"done","artifacts":{"plan":"# 方案\n改 a.ts","verify":["bun test a"]}},
          {"stage":"implement","label":"实现","n":1,"model":"sonnet","startedAt":"2026-11-04T10:02:00.000Z","endedAt":"2026-11-04T10:12:00.000Z","outcome":"done","summary":"改了","artifacts":{"summary":"修了 token 过期","files":["src/a.ts","src/b.ts"]}},
          {"stage":"test","label":"自测","n":1,"startedAt":"2026-11-04T10:12:00.000Z","endedAt":"2026-11-04T10:12:30.000Z","outcome":"done","artifacts":{"verdict":{"passed":false,"failed":["a.test.ts"]}}},
          {"stage":"review","label":"评审","n":1,"model":"codex","startedAt":"2026-11-04T10:13:00.000Z","endedAt":"2026-11-04T10:15:00.000Z","outcome":"done","artifacts":{"verdict":"changes","issues":[{"file":"src/a.ts","problem":"没判空","fix":"加 ?."}]}},
          {"stage":"review","label":"评审","n":2,"model":"codex","startedAt":"2026-11-04T10:16:00.000Z","endedAt":"2026-11-04T10:17:00.000Z","outcome":"done","artifacts":{"verdict":"pass"}}
        ]}}}"""

    @Test fun `详情能解，流水线总览与 web Overview 同口径`() {
        val d = AppJson.decodeFromString<WorkItemDetailLite>(DETAIL)
        val pl = d.item!!.pipeline!!
        assertTrue(isCodePipeline(pl))
        assertEquals(listOf("plan", "implement", "test", "review", "ship", "release"), overviewBoxes(pl).map { it.stage })
        val boxes = overviewBoxes(pl).associateBy { it.stage }
        assertEquals("修了 token 过期", boxes["implement"]!!.text)
        assertEquals("2 个文件", boxes["implement"]!!.sub)
        assertEquals("没过：a.test.ts", boxes["test"]!!.text)
        assertEquals("评审 · 2 轮", boxes["review"]!!.head)
        assertEquals("通过", boxes["review"]!!.text)        // 取最后一轮
        assertEquals("o/r/pull/7", boxes["ship"]!!.text)
        assertEquals("目标 master · 已合", boxes["ship"]!!.sub)
        assertEquals("master → prod", boxes["release"]!!.text)
        assertTrue(nodePickable(pl, "review"))
        assertFalse(nodePickable(pl, "ship"))
        assertEquals(listOf(2, 1), runsOfStage(pl, "review").map { it.n })   // 新的在前
        assertEquals("第 2 轮 · codex · 1 分钟 · 完成", runMeta(runsOfStage(pl, "review")[0]))
        assertFalse(isCodePipeline(pl.copy(route = "answer")))
        assertFalse(isCodePipeline(null))
    }

    @Test fun `产物：方案 测试 文件 自测 评审 没改的`() {
        assertEquals(listOf(ArtSection("md", "方案", "x"), ArtSection("list", "要跑的测试", items = listOf("bun test a"))),
            artifactSections(obj("""{"plan":"x","verify":["bun test a"]}""")))
        assertEquals(listOf(ArtSection("kv", "做了什么", "s"), ArtSection("list", "改了 1 个文件", items = listOf("a.ts")), ArtSection("list", "没改的意见", items = listOf("命名 — 不在范围"))),
            artifactSections(obj("""{"summary":"s","files":["a.ts"],"declined":[{"issue":"命名","why":"不在范围"}]}""")))
        assertEquals(listOf(ArtSection("kv", "自测", "通过（真跑过）", tone = "ok")), artifactSections(obj("""{"verdict":{"passed":true,"failed":[]}}""")))
        assertEquals(listOf(ArtSection("kv", "自测", "项目没有可跑的测试"), ArtSection("list", "失败的用例", items = listOf("x"))), artifactSections(obj("""{"noTests":true,"failures":["x"]}""")))
        assertEquals(listOf(ArtSection("kv", "评审", "要改 1 条", tone = "warn"), ArtSection("list", "评审意见", items = listOf("a.ts 没判空\n建议：加 ?."))),
            artifactSections(obj("""{"verdict":"changes","issues":[{"file":"a.ts","problem":"没判空","fix":"加 ?."}]}""")))
        assertEquals(listOf(ArtSection("kv", "路线", "小改动 · 一行")), artifactSections(obj("""{"route":"simple","reason":"一行"}""")))
        assertEquals(emptyList<ArtSection>(), artifactSections(obj("{}")))
    }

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
