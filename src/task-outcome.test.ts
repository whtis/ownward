// W9-1：任务结束的失败单口径（移植自 3e1a137）——130 / 143 人按的停不开单、0 结案旧单、其余非零开 decide
import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { applyTaskOutcome, isInterruptExit, taskExitKind, taskInterruptLabel } from "./task-outcome.ts";
import { endOutcome } from "./task-end-notice.ts";

function spy() {
  const calls = { open: [] as any[], resolve: [] as [string, string][] };
  return { calls, deps: { openAction: (a: any) => { calls.open.push(a); }, resolveAction: (id: string, r: string) => { calls.resolve.push([id, r]); } } };
}

describe("applyTaskOutcome", () => {
  test("130（Ctrl-C / interrupted）与 143（SIGTERM）：不开单、不结单", () => {
    for (const exitCode of [130, 143]) {
      const s = spy();
      expect(applyTaskOutcome({ id: "20261105-abcd", project: "ownward", exitCode }, s.deps)).toBe("interrupted");
      expect(s.calls.open).toHaveLength(0);
      expect(s.calls.resolve).toHaveLength(0);
    }
    expect(isInterruptExit(130)).toBe(true);
    expect(isInterruptExit(143)).toBe(true);
    expect(isInterruptExit(1)).toBe(false);
    expect(isInterruptExit(undefined)).toBe(false);
  });
  test("非零（1 / 137 / 没有退出码）：开 task-fail decide，带上给的拍板选项", () => {
    for (const exitCode of [1, 137, undefined]) {
      const s = spy();
      expect(applyTaskOutcome({ id: "t1", project: "ownward", exitCode }, s.deps, { options: ["重试", "知道了"] })).toBe("opened");
      expect(s.calls.open[0]).toMatchObject({ id: "task-fail:t1", kind: "decide", source: "dispatch", ref: { task_id: "t1" }, options: ["重试", "知道了"] });
    }
    const s = spy();
    applyTaskOutcome({ id: "t1", project: "p", exitCode: 2 }, s.deps);
    expect(s.calls.open[0].options).toBeUndefined();   // 非流水线任务没有「重试」入口，不带选项
  });
  test("0：结案 task-fail:<id>，不开新单", () => {
    const s = spy();
    expect(applyTaskOutcome({ id: "t1", project: "ownward", exitCode: 0 }, s.deps)).toBe("resolved");
    expect(s.calls.resolve).toEqual([["task-fail:t1", "task_succeeded"]]);
    expect(s.calls.open).toHaveLength(0);
  });
  test("taskExitKind / 中断文案", () => {
    expect([0, 1, 130, 143, undefined].map(taskExitKind)).toEqual(["succeeded", "failed", "interrupted", "interrupted", "failed"]);
    expect(taskInterruptLabel({ project: "p", task: "加 multiply", exitCode: 143 })).toBe("⏹ 编码任务已中断 [p] 加 multiply\n退出码 143（SIGTERM）");
  });
});

describe("与 A6「只播一次」的口径", () => {
  test("任务中断不算结束：不播「编码任务结束」、不算失败翻转", () => {
    expect(endOutcome({ exitCode: 130 } as any)).toBeNull();
    expect(endOutcome({ exitCode: 143 } as any)).toBeNull();
    expect(endOutcome({ exitCode: 1 } as any)).toBe(false);
    expect(endOutcome({ exitCode: 0 } as any)).toBe(true);
  });
  test("daemon 接线：reapOne 里先播结束、再走 applyTaskOutcome，且终态事件与 Shift 结算即时触发 kickReap", () => {
    const daemon = readFileSync(join(import.meta.dir, "daemon.ts"), "utf8");
    const reap = daemon.slice(daemon.indexOf("const reapOne = async"), daemon.indexOf("const finished = reapExited()"));
    expect(reap.indexOf("announceTaskEnd(t,")).toBeGreaterThan(0);
    expect(reap.indexOf("announceTaskEnd(t,")).toBeLessThan(reap.indexOf("applyTaskOutcome(t)"));
    expect(reap).not.toContain("openAction(");   // 开单只在 task-outcome.ts 一处
    expect(daemon).toContain("kickReap(); kickReports();");
    expect(daemon).toContain("m.shiftService().setOnSettled(() => kickReap());");
  });
});

test("真实 Action 台账：失败开单 → 下一轮成功结案；中断不留单；结案是精确 id（t1 不连带 t10）", async () => {
  const root = mkdtempSync(join(tmpdir(), "ownward-task-outcome-"));
  try {
    const mod = (f: string) => JSON.stringify(join(import.meta.dir, f));
    const script = `import{applyTaskOutcome}from ${mod("task-outcome.ts")};import{listActions}from ${mod("actions.ts")};`
      + `applyTaskOutcome({id:"t1",project:"p",exitCode:1});applyTaskOutcome({id:"t10",project:"p",exitCode:1});`
      + `const mid=listActions(true).find(a=>a.id==="task-fail:t1")?.state;`
      + `applyTaskOutcome({id:"t1",project:"p",exitCode:0});`
      + `applyTaskOutcome({id:"t2",project:"p",exitCode:130});applyTaskOutcome({id:"t3",project:"p",exitCode:143});`
      + `console.log(JSON.stringify({mid,rows:listActions(true)}))`;
    const proc = Bun.spawn([process.execPath, "-e", script], { env: { ...process.env, OWNWARD_DATA_ROOT: root }, stdout: "pipe", stderr: "pipe" });
    const out = await new Response(proc.stdout).text();
    expect(await proc.exited).toBe(0);
    const { mid, rows } = JSON.parse(out.trim().split("\n").at(-1)!);
    expect(mid).toBe("open");
    expect(rows.find((a: any) => a.id === "task-fail:t1")).toMatchObject({ state: "resolved", resolution: "task_succeeded" });
    expect(rows.find((a: any) => a.id === "task-fail:t10")).toMatchObject({ state: "open" });
    expect(rows.some((a: any) => a.id === "task-fail:t2" || a.id === "task-fail:t3")).toBeFalse();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
