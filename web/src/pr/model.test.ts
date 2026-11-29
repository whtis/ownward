import { describe, expect, test } from "bun:test";
import { bucketLabel, checkTone, checksSummary, defaultOpen, headline, lineKind, mergeableLabel, needsBody, parsePrId, reviewLabel, splitDiff, BIG_FILE } from "./model.ts";

describe("地址与状态文案（照搬旧 web/pr.js）", () => {
  test("parsePrId", () => {
    expect(parsePrId("pr:owner/repo#12")).toEqual({ repo: "owner/repo", num: 12 });
    expect(parsePrId("pr:o.rg/re-po_1#3")).toEqual({ repo: "o.rg/re-po_1", num: 3 });
    expect(parsePrId("pr:repo#1")).toBeNull();
    expect(parsePrId("pr:o/r#x")).toBeNull();
    expect(parsePrId("20261104-abcd")).toBeNull();
  });
  test("列表标签 prStateTag", () => {
    expect(bucketLabel({ bucket: "review", state: "conflict" })).toEqual({ tone: "warn", text: "待 Review" });
    expect(["ci-fail", "conflict", "changes", "ready", "waiting"].map((s) => bucketLabel({ bucket: "mine", state: s as any }))).toEqual([
      { tone: "bad", text: "CI 失败" }, { tone: "bad", text: "冲突" }, { tone: "warn", text: "被要求修改" }, { tone: "ok", text: "可合并" }, { tone: "", text: "等待中" }]);
    expect(bucketLabel({ bucket: "mine" })).toEqual({ tone: "", text: "" });
  });
  test("合并性 / 评审结论 / 检查色调", () => {
    expect(mergeableLabel("CONFLICTING")?.tone).toBe("bad");
    expect(mergeableLabel("MERGEABLE")?.text).toBe("可合并");
    expect(mergeableLabel("UNKNOWN")).toBeNull();
    expect(reviewLabel("APPROVED")?.text).toBe("已 Approve");
    expect(reviewLabel("CHANGES_REQUESTED")?.tone).toBe("bad");
    expect(reviewLabel("REVIEW_REQUIRED")?.tone).toBe("warn");
    expect(reviewLabel("")).toBeNull();
    expect(["failure", "ERROR", "TIMED_OUT", "CANCELLED", "SUCCESS", "completed", "PENDING", ""].map(checkTone)).toEqual(["bad", "bad", "bad", "bad", "ok", "ok", "warn", "warn"]);
  });
  test("检查一句话 + 详情头", () => {
    expect(checksSummary([])).toBeNull();
    expect(checksSummary([{ state: "SUCCESS" }, { state: "FAILURE" }])).toEqual({ tone: "bad", text: "1 项检查失败" });
    expect(checksSummary([{ state: "SUCCESS" }, { state: "PENDING" }])).toEqual({ tone: "warn", text: "1 项检查进行中" });
    expect(checksSummary([{ state: "SUCCESS" }])).toEqual({ tone: "ok", text: "1 项检查全过" });
    const d = { mergeable: "MERGEABLE", reviewDecision: "", checks: [{ name: "ci", state: "SUCCESS" }] };
    expect(headline(d, { bucket: "review" }).text).toBe("等你 Review");
    expect(headline({ ...d, mergeable: "CONFLICTING" }, { bucket: "review" }).tone).toBe("bad");
    expect(headline({ ...d, reviewDecision: "APPROVED" }, { bucket: "mine" }).text).toBe("已 Approve，可以合并");
    expect(headline({ ...d, reviewDecision: "APPROVED", checks: [{ name: "ci", state: "PENDING" }] }, null)).toEqual({ tone: "run", text: "1 项检查进行中" });
    expect(headline(d, { bucket: "mine", ignored: true }).tone).toBe("done");
    expect(needsBody("comment") && needsBody("request-changes") && !needsBody("approve") && !needsBody("merge")).toBe(true);
  });
});

const DIFF = `diff --git a/src/a.ts b/src/a.ts
index 111..222 100644
--- a/src/a.ts
+++ b/src/a.ts
@@ -1,3 +1,3 @@
 keep
-old
+new
+more
diff --git a/gone.txt b/gone.txt
deleted file mode 100644
--- a/gone.txt
+++ /dev/null
@@ -1 +0,0 @@
-bye
diff --git a/img.png b/img.png
Binary files a/img.png and b/img.png differ
`;

describe("diff 按文件切", () => {
  test("文件、增删数、删除文件的路径、二进制", () => {
    const s = splitDiff(DIFF);
    expect(s.files.map((f) => [f.path, f.add, f.del, f.binary])).toEqual([["src/a.ts", 2, 1, false], ["gone.txt", 0, 1, false], ["img.png", 0, 0, true]]);
    expect(s.files[0].lines[0]).toBe("diff --git a/src/a.ts b/src/a.ts");
    expect(s.files[0].lines.at(-1)).toBe("+more");
    expect(s.truncated).toBe(false);
  });
  test("截断标记被认出、不算进文件", () => {
    const s = splitDiff(DIFF + "\n\n…(diff 过大已截断，完整版去 GitHub 看)");
    expect(s.truncated).toBe(true);
    expect(s.files.at(-1)!.lines.some((l) => l.includes("截断"))).toBe(false);
  });
  test("空 diff / 没有 diff --git 头", () => {
    expect(splitDiff("").files).toEqual([]);
    expect(splitDiff("garbage line").preamble).toEqual(["garbage line"]);
  });
  test("默认折叠：大文件、二进制、整份太大", () => {
    const s = splitDiff(DIFF);
    expect(defaultOpen(s.files)).toEqual([true, true, false]);
    const big = { path: "x", oldPath: "x", lines: Array(BIG_FILE + 1).fill(" a"), add: 0, del: 0, binary: false };
    expect(defaultOpen([big, s.files[0]])).toEqual([false, true]);
    const many = Array.from({ length: 6 }, () => ({ ...big, lines: Array(290).fill(" a") }));
    expect(defaultOpen(many).every((x) => !x)).toBe(true);
  });
  test("行类别", () => {
    expect(["@@ -1 +1 @@", "+++ b/x", "--- a/x", "+a", "-b", " c", "index 1..2"].map(lineKind)).toEqual(["hunk", "meta", "meta", "add", "del", "ctx", "meta"]);
  });
});
