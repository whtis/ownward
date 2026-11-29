// 前端里不再有「去旧工作台」的链接：W5 时功能已有的换成新路由、没有的指到 /legacy/；V3 删掉旧 web 后 /legacy/ 也一起没了
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { SETTINGS_SECTIONS } from "./settings/sections.ts";

const files = [...new Bun.Glob("**/*.{ts,tsx}").scanSync({ cwd: import.meta.dir })].filter((f) => !/\.test\.tsx?$/.test(f));
/** 去掉注释后的代码行（注释里提旧 web 是说明出处，不是给人点的链接） */
const codeLines = (f: string) => readFileSync(`${import.meta.dir}/${f}`, "utf8").split("\n").map((l, i) => ({ f, n: i + 1, l })).filter(({ l }) => !/^\s*(\/\/|\*|\/\*)/.test(l));
const all = files.flatMap(codeLines);

test("界面文案里不再有「旧工作台」——要么换成新路由，要么写「旧版」", () => {
  expect(all.filter(({ l }) => /t\("[^"]*旧工作台/.test(l)).map(({ f, n }) => `${f}:${n}`)).toEqual([]);
});
test("不再链到旧 web 形状的地址（/?tab=tasks|calendar|system…、/next/）", () => {
  expect(all.filter(({ l }) => /["'`]\/(\?tab=(tasks|calendar|system|chat|feed|lark|mail|pr|vets)\b|next\/)/.test(l)).map(({ f, n }) => `${f}:${n}`)).toEqual([]);
});
test("不再有指到 /legacy/ 的链接（旧 web 已删，那是 404）", () => {
  expect(all.filter(({ l }) => /["'`]\/legacy\b/.test(l)).map(({ f, n }) => `${f}:${n}`)).toEqual([]);
});
test("抽屉「任务 / 审批」组件的全局规则链到设置 · 审批（那一节真的存在）", () => {
  const src = readFileSync(`${import.meta.dir}/work/Drawer.tsx`, "utf8") + "\n" + readFileSync(`${import.meta.dir}/work/gaps.tsx`, "utf8");
  expect(src).toContain('navigate({ tab: "settings", item: "approvals" })');
  expect(SETTINGS_SECTIONS.some((s) => s.id === "approvals")).toBe(true);
});
