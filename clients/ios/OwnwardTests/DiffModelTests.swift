// 统一 diff 纯解析测试（web/src/conversation/diff.test.ts 同口径）
import Foundation
import Testing
@testable import Ownward

@Suite(.lang(.zh))
struct DiffModelTests {
    private let sample = """
    === 任务全量改动 3de3fab1..工作区（含 agent 已提交部分）===
    diff --git a/src/sum.ts b/src/sum.ts
    index 1111111..2222222 100644
    --- a/src/sum.ts
    +++ b/src/sum.ts
    @@ -1,3 +1,7 @@
     export function sum(a: number, b: number) {
       return a + b;
     }
    +
    +export function multiply(a: number, b: number) {
    +  return a * b;
    +}
    diff --git a/src/sum.test.ts b/src/sum.test.ts
    --- a/src/sum.test.ts
    +++ b/src/sum.test.ts
    @@ -5,2 +5,3 @@ describe("sum", () => {
    -  old();
    +  neu();
    +  more();
       ctx();
    \\ No newline at end of file
    diff --git a/img.png b/img.png
    new file mode 100644
    Binary files /dev/null and b/img.png differ

    === 未跟踪的新文件 ===
    docs/new.md
    """

    @Test func 按文件切块与统计和web一致() {
        let files = parseUnifiedDiff(sample)
        #expect(files.map(\.path) == ["src/sum.ts", "src/sum.test.ts", "img.png", "docs/new.md"])
        #expect(files[0].add == 4 && files[0].del == 0)
        #expect(String(files[0].hunks[0].lines.map(\.t)) == "   ++++")
        #expect(files[0].hunks[0].lines[3].newNo == 4)
        #expect(files[1].add == 2 && files[1].del == 1)
        #expect(files[1].hunks[0].lines[0] == DiffLine(t: "-", text: "  old();", oldNo: 5, newNo: nil))
        #expect(files[1].hunks[0].lines[1] == DiffLine(t: "+", text: "  neu();", oldNo: nil, newNo: 5))
        #expect(files[2].binary && files[2].status == "added")
        #expect(files[3].untracked)
        #expect(diffStatOf(files) == DiffStat(files: 4, add: 6, del: 1))
    }

    @Test func 空串与改名带空格路径() {
        #expect(parseUnifiedDiff("").isEmpty)
        #expect(parseUnifiedDiff("(无改动)").isEmpty)
        let files = parseUnifiedDiff("diff --git a/a b.ts b/a b.ts\n--- a/a b.ts\n+++ b/a b.ts\n@@ -1 +1 @@\n-x\n+y\ndiff --git a/old.ts b/new.ts\nsimilarity index 90%\nrename from old.ts\nrename to new.ts\n")
        #expect(files[0].path == "a b.ts")
        #expect(files[1].path == "new.ts" && files[1].oldPath == "old.ts" && files[1].status == "renamed")
    }

    @Test func stat解析与引用格式() {
        #expect(parseStatLine(" src/a.ts | 3 ++-\n 2 files changed, 31 insertions(+), 2 deletions(-)") == DiffStat(files: 2, add: 31, del: 2))
        #expect(parseStatLine("1 file changed, 1 insertion(+)") == DiffStat(files: 1, add: 1, del: 0))
        #expect(parseStatLine("") == nil)
        #expect(quoteDiffLine(path: "src/a.ts", line: DiffLine(t: "+", text: "", oldNo: nil, newNo: 12)) == "> src/a.ts:12\n")
        #expect(quoteDiffLine(path: "src/a.ts", line: DiffLine(t: "-", text: "", oldNo: 7, newNo: nil)) == "> src/a.ts:7\n")
        #expect(quoteDiffLine(path: "src/a.ts", line: nil, hunk: DiffHunk(header: "", oldStart: 1, newStart: 40, lines: [])) == "> src/a.ts:40\n")
        #expect(quoteDiffLine(path: "src/a.ts", line: nil) == "> src/a.ts\n")
    }
}
