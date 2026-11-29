import { describe, expect, test } from "bun:test";
import { diffStatOf, parseStatLine, parseUnifiedDiff, quoteLine, repoSlugOf } from "./diff.ts";

const SAMPLE = `=== 任务全量改动 3de3fab1..工作区（含 agent 已提交部分）===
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
`;

describe("parseUnifiedDiff", () => {
  test("按文件切块、数 +/−、行号跟着 hunk 头走；未跟踪段单独成项", () => {
    const files = parseUnifiedDiff(SAMPLE);
    expect(files.map((f) => f.path)).toEqual(["src/sum.ts", "src/sum.test.ts", "img.png", "docs/new.md"]);
    expect(files[0]).toMatchObject({ add: 4, del: 0, status: "modified" });
    expect(files[0]!.hunks[0]!.lines.map((l) => l.t).join("")).toBe("   ++++");
    expect(files[0]!.hunks[0]!.lines[3]).toEqual({ t: "+", text: "", oldNo: null, newNo: 4 });
    expect(files[0]!.hunks[0]!.lines[4]!.newNo).toBe(5);
    expect(files[1]).toMatchObject({ add: 2, del: 1 });
    expect(files[1]!.hunks[0]!.lines[0]).toEqual({ t: "-", text: "  old();", oldNo: 5, newNo: null });
    expect(files[1]!.hunks[0]!.lines[1]).toEqual({ t: "+", text: "  neu();", oldNo: null, newNo: 5 });
    expect(files[1]!.hunks[0]!.lines[3]).toEqual({ t: " ", text: "  ctx();", oldNo: 6, newNo: 7 });
    expect(files[2]).toMatchObject({ binary: true, status: "added", hunks: [] });
    expect(files[3]).toMatchObject({ untracked: true, status: "untracked" });
    expect(diffStatOf(files)).toEqual({ files: 4, add: 6, del: 1 });
  });
  test("空串 / (无改动) / 纯文本：没有文件块就是空数组，不报错", () => {
    expect(parseUnifiedDiff("")).toEqual([]);
    expect(parseUnifiedDiff("(无改动)")).toEqual([]);
  });
  test("改名与带空格的路径", () => {
    const files = parseUnifiedDiff(`diff --git a/a b.ts b/a b.ts\n--- a/a b.ts\n+++ b/a b.ts\n@@ -1 +1 @@\n-x\n+y\ndiff --git a/old.ts b/new.ts\nsimilarity index 90%\nrename from old.ts\nrename to new.ts\n`);
    expect(files[0]!.path).toBe("a b.ts");
    expect(files[1]).toMatchObject({ path: "new.ts", oldPath: "old.ts", status: "renamed" });
  });
});

describe("parseStatLine / quoteLine / repoSlugOf", () => {
  test("git diff --stat 的尾行", () => {
    expect(parseStatLine(" src/a.ts | 3 ++-\n 2 files changed, 31 insertions(+), 2 deletions(-)")).toEqual({ files: 2, add: 31, del: 2 });
    expect(parseStatLine("1 file changed, 1 insertion(+)")).toEqual({ files: 1, add: 1, del: 0 });
    expect(parseStatLine("")).toBeNull();
    expect(parseStatLine("git 状态读不出")).toBeNull();
  });
  test("引用：新行号优先，删除行用旧行号，没选行用 hunk 起点", () => {
    expect(quoteLine("src/a.ts", { t: "+", text: "", oldNo: null, newNo: 12 })).toBe("> src/a.ts:12\n");
    expect(quoteLine("src/a.ts", { t: "-", text: "", oldNo: 7, newNo: null })).toBe("> src/a.ts:7\n");
    expect(quoteLine("src/a.ts", null, { header: "", oldStart: 1, newStart: 40, lines: [] })).toBe("> src/a.ts:40\n");
    expect(quoteLine("src/a.ts", null)).toBe("> src/a.ts\n");
  });
  test("PR 地址 → owner/repo", () => {
    expect(repoSlugOf("https://github.com/acme/voice-bot/pull/88")).toBe("acme/voice-bot");
    expect(repoSlugOf("https://evil.com/github.com/a/b/pull/1")).toBe("");
    expect(repoSlugOf(undefined)).toBe("");
  });
});
