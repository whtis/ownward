import { describe, expect, test } from "bun:test";
import type { DevRecentItem } from "../types.ts";
import type { WorkItemX } from "./list-model.ts";
import { needsYouBadgeCount, routineReports, v4WorkSections } from "./mobile-model.ts";

function item(id: string, column: WorkItemX["column"], over: Partial<WorkItemX> = {}): WorkItemX {
  return {
    id, kind: "task", title: `标题 ${id}`,
    who: { roleName: "api-gateway Owner", project: "api-gateway" },
    column, reason: "", pending: 0, nodes: [], conclusion: "",
    lastAt: 1000, startedAt: "2026-11-04T02:00:00Z",
    links: { sessionId: id }, seen: false, fresh: false, acts: [],
    ...over,
  };
}

describe("mobile V4 work sections (SELF.md rule 12 shared table)", () => {
  test("1. 自动任务待批无视 hand 筛选，始终置顶出现在『等你』且徽标按会话去重计 1 件", () => {
    const autoBlocked = item("auto-1", "needs-you", { automated: true, pending: 1, reason: "待批准" });
    const autoDone = item("auto-2", "done", { automated: true, conclusion: "巡检正常" });
    const humanDone = item("human-1", "done", { conclusion: "改好了" });
    const sections = v4WorkSections([autoBlocked, autoDone, humanDone], [], ["auto-1"], "hand");
    expect(sections.map((s) => s.key)).toEqual(["needs-you", "done"]);
    expect(sections[0]?.items.map((x) => x.id)).toEqual(["auto-1"]);
    expect(sections[1]?.items.map((x) => x.id)).toEqual(["human-1"]);
    expect(needsYouBadgeCount([autoBlocked, item("auto-1#2", "needs-you", { automated: true, links: { sessionId: "auto-1", threadIndex: 2 } })], ["auto-1"])).toBe(1);
  });

  test("2. 零空桶与来源分流：空组不画，auto 只看自动运行，all 看全部", () => {
    const autoDone = item("auto-2", "done", { automated: true });
    const humanRun = item("human-1", "running");
    expect(v4WorkSections([autoDone, humanRun], [], [], "hand").map((s) => s.key)).toEqual(["running"]);
    expect(v4WorkSections([autoDone, humanRun], [], [], "auto").map((s) => s.key)).toEqual(["done"]);
    expect(v4WorkSections([autoDone, humanRun], [], [], "all").map((s) => s.key)).toEqual(["running", "done"]);
  });

  test("3. 已读结论有新进展（seen=false）重新回到未读列表", () => {
    const seenOld = item("t1", "done", { seen: true });
    expect(v4WorkSections([seenOld], [], [], "hand")[0]?.items).toEqual([]);
    expect(v4WorkSections([seenOld], [], [], "hand")[0]?.seen.map((x) => x.id)).toEqual(["t1"]);
    const progressed = item("t1", "done", { seen: false, conclusion: "新结论" });
    expect(v4WorkSections([progressed], [], [], "hand")[0]?.items.map((x) => x.id)).toEqual(["t1"]);
  });

  test("4. 搜索合并较早会话且已有线程卡的父会话不重复", () => {
    const thread = item("s1#2", "done", { kind: "thread", title: "定位登录超时", links: { sessionId: "s1", threadIndex: 2 } });
    const recent: DevRecentItem[] = [
      { id: "s1", project: "erp", title: "定位登录超时", mode: "claude", status: "done", runnerState: { pending: [], turn: "" }, startedAt: "", lastAt: 900, msgs: 4, userMsgs: 2, last: "好" },
      { id: "older-human", project: "erp", title: "上周重构登录页", mode: "codex", status: "done", runnerState: { pending: [], turn: "" }, startedAt: "", lastAt: 500, msgs: 6, userMsgs: 2, last: "完成" },
      { id: "older-auto", project: "erp", title: "定时登录巡检", mode: "codex", status: "done", runnerState: { pending: [], turn: "" }, startedAt: "", lastAt: 400, msgs: 2, userMsgs: 1, last: "正常", automated: true },
    ];
    const handHits = v4WorkSections([thread], recent, [], "hand", "登录");
    const ids = handHits.flatMap((s) => [...s.items, ...s.seen]).map((x) => x.id);
    expect(ids).toEqual(["s1#2", "older-human"]);
  });

  test("5. 例行回报按 roleId+标题 归并 ×N，同名不同角色分开计数", () => {
    const r1Old = item("a1", "done", { title: "[定时] 每日记忆整理", automated: true, lastAt: 1000, who: { roleId: "mem-work", roleName: "工作记忆", project: "vault" } });
    const r1New = item("a2", "done", { title: "[定时] 每日记忆整理", automated: true, lastAt: 2000, who: { roleId: "mem-work", roleName: "工作记忆", project: "vault" } });
    const r2 = item("a3", "done", { title: "[定时] 每日记忆整理", automated: true, lastAt: 1500, who: { roleId: "mem-priv", roleName: "个人记忆", project: "vault" } });
    const blocked = item("a4", "needs-you", { title: "[定时] 异常告警", automated: true, lastAt: 3000, who: { roleId: "ops", roleName: "运维", project: "ops" } });
    const rows = routineReports([r1Old, r1New, r2, blocked]);
    expect(rows.map((r) => [r.item.id, r.count])).toEqual([["a2", 2], ["a3", 1]]);
  });
});
