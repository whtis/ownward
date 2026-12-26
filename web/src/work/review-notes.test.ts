import { expect, test } from "bun:test";
import { parseUnifiedDiff } from "../conversation/diff.ts";
import { anchorOf, locate, reviewText } from "./review-notes.ts";

function files(body: string, at = 3, path = "src/a.ts") {
  return parseUnifiedDiff(`diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -2 +${at},3 @@\n${body}\n`);
}
const select = (fs: ReturnType<typeof files>, start: number, end = start) =>
  anchorOf({ file: fs[0]!, hunk: fs[0]!.hunks[0]!, start, end });

test("新旧行号各自计算，连续增删行、子目录 b 和尾部空行不干扰位置", () => {
  const fs = files("--- removed\n+++ added\n+next()", 3, "b/index.ts");
  const a = select(fs, 0, 2);
  expect(a).toMatchObject({ path: "b/index.ts", range: "-2 +3–4", lines: ["--- removed", "+++ added", "+next()"] });
  expect(fs[0]!.hunks[0]!.lines.length).toBe(3);
  expect(select(fs, 0).range).toBe("-2");
  expect(select(fs, 2).range).toBe("+4");
  expect(select(files("+ok", 4, "src b/x.ts"), 0).path).toBe("src b/x.ts");
});

test("同一版本保留原行，变更后只接受同路径且完整唯一的片段", () => {
  const before = files("+one\n+two\n+one");
  const a = select(before, 0, 1);
  expect(locate(select(before, 2), before)).toMatchObject({ state: "exact", span: { start: 2 } });
  const repeated = files("+one\n+one\n+one");
  const third = select(repeated, 2);
  expect(locate(third, repeated)).toMatchObject({ state: "exact", span: { start: 2 } });
  expect(locate(third, files("+one")).state).toBe("ambiguous");
  const moved = files("+zero\n+one\n+two", 10);
  const match = locate(a, moved);
  expect(match.state).toBe("moved");
  expect(anchorOf(match.span!).range).toBe("+11–12");
  expect(locate(a, files("+one\n+two\n+one\n+two", 9)).state).toBe("ambiguous");
  expect(locate(a, files("+one\n+two\n…(截断)", 9)).state).toBe("ambiguous");
  expect(locate(a, files("+one\n+two", 3, "x/src/a.ts")).state).toBe("missing");
  expect(locate(a, files("-one\n+two")).state).toBe("missing");
  expect(locate(a, files("+changed\n+two")).state).toBe("missing");
  expect(locate(select(files("+}"), 0), files("+}", 7)).state).toBe("ambiguous");
});

test("发送内容绑定收件会话和最新补丁，任何一条存疑都不形成部分提交", () => {
  const before = files("+one\n+two");
  const after = files("+one\n+two", 10);
  const drafts = [0, 1].map((i) => ({ id: String(i), anchor: select(before, i), comment: `fix ${i}` }));
  const tr = (key: string, ...args: (number | string)[]) => key.replace(/\{(\d+)\}/g, (_, n) => String(args[Number(n)]));
  const text = reviewText("task-a", drafts, after, tr);
  expect(text).toContain("task-a");
  expect(text).toContain(select(after, 0).version);
  expect(text).toContain("src/a.ts +10");
  expect(text).toContain("> +two\nfix 1");
  expect(reviewText("task-a", drafts, files("+one"), tr)).toBeNull();
});
