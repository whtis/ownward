import { expect, test } from "bun:test";
import { auditMatrix } from "./draft-model-matrix.ts";

test("漏端、无理由不适用、失败、未测和重复行不会进入通过数", () => {
  expect(auditMatrix("").missing).toContain("清单表头或列顺序错误");
  const result = auditMatrix([
    "| 端 | 主机来源 | 同包两次更新 | 点选回填 | 回退 | 证据或限制 |",
    "|---|---|---|---|---|---|",
    "| iOS | 通过 | 不适用 | 未测 | 失败 | 测试记录 |",
    "| Windows 内置 | 未测 | 不适用（宿主随包安装） | 未测 | 未测 | 见解包用例 |",
    ...Array(2).fill("| Web | 通过 | 通过 | 通过 | 通过 | 用例 |"),
  ].join("\n"));
  expect(result.passed).toEqual(["iOS / 主机来源"]);
  expect(result.failed).toEqual(["iOS / 回退"]);
  expect(result.untested).toHaveLength(4);
  expect(result.na).toEqual(["Windows 内置 / 同包两次更新"]);
  expect(result.missing).toContain("Android");
  expect(result.missing).toContain("Web");
  expect(result.missing).toContain("iOS / 同包两次更新");
});
