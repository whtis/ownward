import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import {
  mergePlainJson,
  mergeWindowStringDict,
  parseWindowStringDict,
  tryAutoResolveStructuredConflicts,
} from "./merge-structured.ts";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length) {
    const d = tempDirs.pop()!;
    try { rmSync(d, { recursive: true, force: true }); } catch { /* 清理容错 */ }
  }
});

function git(cwd: string, ...args: string[]): string {
  const res = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" });
  if (res.exitCode !== 0) {
    throw new Error(`git failed (${args.join(" ")}): ${Buffer.from(res.stderr).toString("utf8")}`);
  }
  return Buffer.from(res.stdout).toString("utf8").trim();
}

describe("merge-structured（第一层确定性无损 3-way 合流）", () => {
  test("window.I18N_EN 双分支末尾追加互不重叠的词条可 100% 无损合流并保留分段", () => {
    const base = [
      `"use strict";`,
      `/* 头注释 */`,
      `window.I18N_EN = {`,
      `/* ── ① 前端 ── */`,
      `"工作":"Work",`,
      `/* ── ② 服务端 ── */`,
      `"失败":"Failed",`,
      `};`,
      ``,
    ].join("\n");
    const ours = [
      `"use strict";`,
      `/* 头注释 */`,
      `window.I18N_EN = {`,
      `/* ── ① 前端 ── */`,
      `"工作":"Work",`,
      `"远程":"Remote",`,
      `/* ── ② 服务端 ── */`,
      `"失败":"Failed",`,
      `"远端主机 {0}":"Remote host {0}",`,
      `};`,
      ``,
    ].join("\n");
    const theirs = [
      `"use strict";`,
      `/* 头注释 */`,
      `window.I18N_EN = {`,
      `/* ── ① 前端 ── */`,
      `"工作":"Work",`,
      `"资料库":"Library",`,
      `/* ── ② 服务端 ── */`,
      `"失败":"Failed",`,
      `"删除分享":"Delete share"`,
      `};`,
      ``,
    ].join("\n");

    const res = mergeWindowStringDict(base, ours, theirs);
    expect(res.ok).toBe(true);
    expect(res.content).toBeDefined();

    const win: { I18N_EN?: Record<string, string> } = {};
    new Function("window", res.content!)(win);
    expect(win.I18N_EN).toEqual({
      "工作": "Work",
      "远程": "Remote",
      "资料库": "Library",
      "失败": "Failed",
      "远端主机 {0}": "Remote host {0}",
      "删除分享": "Delete share",
    });
    // 验证分段归位：资料库位于 ① 前端段内、删除分享位于 ② 服务端段内
    const idxSec2 = res.content!.indexOf("② 服务端");
    expect(res.content!.indexOf(`"资料库"`)).toBeLessThan(idxSec2);
    expect(res.content!.indexOf(`"删除分享"`)).toBeGreaterThan(idxSec2);
  });

  test("window.I18N_EN 同名键双侧改出不同译文或修改/删除冲突时拒绝猜测", () => {
    const base = `window.I18N_EN = {\n"设置":"Settings",\n"旧键":"Old",\n};\n`;
    const ours = `window.I18N_EN = {\n"设置":"Preferences",\n"旧键":"Old-edited",\n};\n`;
    const theirs = `window.I18N_EN = {\n"设置":"Config",\n};\n`;

    const res = mergeWindowStringDict(base, ours, theirs);
    expect(res.ok).toBe(false);
    expect(res.conflictingKeys).toEqual(["设置", "旧键"]);
  });

  test("window.I18N_EN 单侧删除、单侧改译文与双侧同值修改均可无损合并", () => {
    const base = `window.I18N_EN = {\n"甲":"A",\n"乙":"B",\n"丙":"C",\n};\n`;
    const ours = `window.I18N_EN = {\n"甲":"A-same",\n"丙":"C-ours",\n};\n`;
    const theirs = `window.I18N_EN = {\n"甲":"A-same",\n"乙":"B",\n"丙":"C",\n"丁":"D",\n};\n`;

    const res = mergeWindowStringDict(base, ours, theirs);
    expect(res.ok).toBe(true);
    const parsed = parseWindowStringDict(res.content!);
    expect(parsed?.entries.get("甲")).toBe("A-same");
    expect(parsed?.entries.has("乙")).toBe(false);
    expect(parsed?.entries.get("丙")).toBe("C-ours");
    expect(parsed?.entries.get("丁")).toBe("D");
  });

  test("非扁平词典 JS 文件（含函数/表达式）严格拒绝解析", () => {
    expect(parseWindowStringDict(`window.APP = { fn: () => 1 };\n`)).toBeNull();
    expect(parseWindowStringDict(`export const x = 1;\n`)).toBeNull();
  });

  test("纯 JSON 对象支持嵌套无损 3-way 合并，数组双侧改动或同键分歧严格拒绝", () => {
    const base = JSON.stringify({ a: 1, nested: { x: "old" }, list: [1] }, null, 2);
    const ours = JSON.stringify({ a: 1, b: 2, nested: { x: "old", y: true }, list: [1] }, null, 2);
    const theirs = JSON.stringify({ a: 1, c: 3, nested: { x: "old", z: false }, list: [1, 2] }, null, 2);
    const ok = mergePlainJson(base, ours, theirs);
    expect(ok.ok).toBe(true);
    expect(JSON.parse(ok.content!)).toEqual({ a: 1, b: 2, c: 3, nested: { x: "old", y: true, z: false }, list: [1, 2] });

    const arrOurs = JSON.stringify({ list: [1, 2] }, null, 2);
    const arrTheirs = JSON.stringify({ list: [1, 3] }, null, 2);
    const badArr = mergePlainJson(JSON.stringify({ list: [1] }), arrOurs, arrTheirs);
    expect(badArr.ok).toBe(false);
    expect(badArr.conflictingKeys).toEqual(["list"]);
  });

  test("真实 git merge 冲突现场：纯词典冲突全自动解决并 stage；混入代码冲突时全量回退不留脏状态", () => {
    const dir = mkdtempSync(join(tmpdir(), "ownward-merge-struct-"));
    tempDirs.push(dir);
    git(dir, "init", "-b", "master");
    git(dir, "config", "user.email", "test@ownward.local");
    git(dir, "config", "user.name", "test");
    git(dir, "config", "core.autocrlf", "false");

    writeFileSync(join(dir, "i18n-en.js"), `window.I18N_EN = {\n"基础":"Base",\n};\n`);
    writeFileSync(join(dir, "code.ts"), "export const x = 1;\n");
    git(dir, "add", ".");
    git(dir, "commit", "-m", "init");

    // 分支 A：只改 i18n-en.js 末尾
    git(dir, "checkout", "-b", "feat/a", "master");
    writeFileSync(join(dir, "i18n-en.js"), `window.I18N_EN = {\n"基础":"Base",\n"分支A":"Branch A",\n};\n`);
    git(dir, "add", "i18n-en.js");
    git(dir, "commit", "-m", "feat a");

    // master 也改 i18n-en.js 末尾
    git(dir, "checkout", "master");
    writeFileSync(join(dir, "i18n-en.js"), `window.I18N_EN = {\n"基础":"Base",\n"主干":"Master",\n};\n`);
    git(dir, "add", "i18n-en.js");
    git(dir, "commit", "-m", "master i18n");

    // 真实 merge 必然冲突，随后调用 tryAutoResolveStructuredConflicts 应 100% 解决
    const m1 = Bun.spawnSync(["git", "-C", dir, "merge", "--no-edit", "feat/a"], { stdout: "pipe", stderr: "pipe" });
    expect(m1.exitCode).not.toBe(0);
    const r1 = tryAutoResolveStructuredConflicts(dir);
    expect(r1.ok).toBe(true);
    expect(r1.resolved).toEqual(["i18n-en.js"]);
    git(dir, "commit", "--no-edit");
    const win: { I18N_EN?: Record<string, string> } = {};
    new Function("window", readFileSync(join(dir, "i18n-en.js"), "utf8"))(win);
    expect(win.I18N_EN).toEqual({ "基础": "Base", "主干": "Master", "分支A": "Branch A" });

    // 分支 B 同时冲突 i18n-en.js + code.ts：必须整体返回 ok=false，不擅自修改或 stage i18n-en.js
    git(dir, "checkout", "-b", "feat/b", "HEAD~1");
    writeFileSync(join(dir, "i18n-en.js"), `window.I18N_EN = {\n"基础":"Base",\n"分支B":"Branch B",\n};\n`);
    writeFileSync(join(dir, "code.ts"), "export const x = 2;\n");
    git(dir, "add", ".");
    git(dir, "commit", "-m", "feat b");

    git(dir, "checkout", "master");
    writeFileSync(join(dir, "code.ts"), "export const x = 3;\n");
    git(dir, "add", "code.ts");
    git(dir, "commit", "-m", "master code");

    const m2 = Bun.spawnSync(["git", "-C", dir, "merge", "--no-edit", "feat/b"], { stdout: "pipe", stderr: "pipe" });
    expect(m2.exitCode).not.toBe(0);
    const r2 = tryAutoResolveStructuredConflicts(dir);
    expect(r2.ok).toBe(false);
    expect(r2.unresolved).toEqual(["code.ts"]);
    // 工作区 i18n-en.js 保持原冲突状态未误 stage，可干净 abort
    const unmerged = git(dir, "diff", "--name-only", "--diff-filter=U").split(/\r?\n/).sort();
    expect(unmerged).toEqual(["code.ts", "i18n-en.js"]);
    git(dir, "merge", "--abort");
  });
});
