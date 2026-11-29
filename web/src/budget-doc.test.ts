// 评审 L7：前端体积预算只在 verify.sh 第 6 步定义一次；SELF.md 和源码注释里写的数要和它一致（曾经 verify 已是 220KB / gzip 72KB，文档还写 150KB）。
// 2026-11-07 拆分后两条：main.js（壳）原始 80KB / gzip 30KB；首屏 JS（main.js + modulepreload 的 chunk）gzip 88KB。
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

const root = `${import.meta.dir}/../..`;
test("文档里的前端体积预算与 verify.sh 一致", () => {
  const v = readFileSync(`${root}/verify.sh`, "utf8");
  const raw = Number(v.match(/JS_BYTES" -lt (\d+)/)?.[1]), gz = Number(v.match(/JS_GZ" -lt (\d+)/)?.[1]), first = Number(v.match(/FIRST_GZ" -lt (\d+)/)?.[1]);
  expect([raw / 1024, gz / 1024, first / 1024]).toEqual([80, 30, 88]);
  const docs = [readFileSync(`${root}/SELF.md`, "utf8"), readFileSync(`${import.meta.dir}/new/pane.tsx`, "utf8"), readFileSync(`${import.meta.dir}/conversation/md.ts`, "utf8")].join("\n");
  const sizes = [...docs.matchAll(/(\d+)\s?KB/g)].map((m) => Number(m[1]));
  for (const n of [150, 220, 72]) expect(sizes).not.toContain(n);
  for (const s of ["80KB", "30KB", "88KB"]) expect(docs).toContain(s);
});
