package ai.ownward.app.ui

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class DiffModelTest {
    private val sample = """
        |=== 任务全量改动 3de3fab1..工作区（含 agent 已提交部分）===
        |diff --git a/src/sum.ts b/src/sum.ts
        |index 1111111..2222222 100644
        |--- a/src/sum.ts
        |+++ b/src/sum.ts
        |@@ -1,3 +1,7 @@
        | export function sum(a: number, b: number) {
        |   return a + b;
        | }
        |+
        |+export function multiply(a: number, b: number) {
        |+  return a * b;
        |+}
        |diff --git a/src/sum.test.ts b/src/sum.test.ts
        |--- a/src/sum.test.ts
        |+++ b/src/sum.test.ts
        |@@ -5,2 +5,3 @@ describe("sum", () => {
        |-  old();
        |+  neu();
        |+  more();
        |   ctx();
        |\ No newline at end of file
        |diff --git a/img.png b/img.png
        |new file mode 100644
        |Binary files /dev/null and b/img.png differ
        |
        |=== 未跟踪的新文件 ===
        |docs/new.md
    """.trimMargin()

    @Test fun `按文件切块与行号统计和web一致`() {
        val files = parseUnifiedDiff(sample)
        assertEquals(listOf("src/sum.ts", "src/sum.test.ts", "img.png", "docs/new.md"), files.map { it.path })
        assertEquals(4, files[0].add)
        assertEquals(0, files[0].del)
        assertEquals("   ++++", files[0].hunks[0].lines.map { it.t }.joinToString(""))
        assertEquals(4, files[0].hunks[0].lines[3].newNo)
        assertEquals(2, files[1].add)
        assertEquals(1, files[1].del)
        assertEquals(DiffLine('-', "  old();", 5, null), files[1].hunks[0].lines[0])
        assertEquals(DiffLine('+', "  neu();", null, 5), files[1].hunks[0].lines[1])
        assertTrue(files[2].binary)
        assertEquals("added", files[2].status)
        assertTrue(files[3].untracked)
        assertEquals(DiffStat(4, 6, 1), diffStatOf(files))
    }

    @Test fun `空串与改名带空格路径`() {
        assertEquals(emptyList<DiffFile>(), parseUnifiedDiff(""))
        assertEquals(emptyList<DiffFile>(), parseUnifiedDiff("(无改动)"))
        val files = parseUnifiedDiff(
            "diff --git a/a b.ts b/a b.ts\n--- a/a b.ts\n+++ b/a b.ts\n@@ -1 +1 @@\n-x\n+y\n" +
                "diff --git a/old.ts b/new.ts\nsimilarity index 90%\nrename from old.ts\nrename to new.ts\n",
        )
        assertEquals("a b.ts", files[0].path)
        assertEquals("new.ts", files[1].path)
        assertEquals("old.ts", files[1].oldPath)
        assertEquals("renamed", files[1].status)
    }

    @Test fun `stat解析与引用格式`() {
        assertEquals(DiffStat(2, 31, 2), parseStatLine(" src/a.ts | 3 ++-\n 2 files changed, 31 insertions(+), 2 deletions(-)"))
        assertEquals(DiffStat(1, 1, 0), parseStatLine("1 file changed, 1 insertion(+)"))
        assertNull(parseStatLine(""))
        assertEquals("> src/a.ts:12\n", quoteDiffLine("src/a.ts", DiffLine('+', "", null, 12)))
        assertEquals("> src/a.ts:7\n", quoteDiffLine("src/a.ts", DiffLine('-', "", 7, null)))
        assertEquals("> src/a.ts:40\n", quoteDiffLine("src/a.ts", null, DiffHunk("", 1, 40, emptyList())))
        assertEquals("> src/a.ts\n", quoteDiffLine("src/a.ts", null))
    }
}
