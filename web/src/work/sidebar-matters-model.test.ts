import { describe, expect, test } from "bun:test";
import type { DevRecentItem } from "../types.ts";
import { NO_PROJECT, type WorkItemX } from "./list-model.ts";
import {
  buildSidebarGroups,
  groupContainingItem,
  mergeSidebarPool,
  SIDEBAR_PAGE_SIZE,
  sliceVisibleGroupItems,
} from "./sidebar-matters-model.ts";

const item = (id: string, column: WorkItemX["column"], over: Partial<WorkItemX> = {}): WorkItemX => ({
  id,
  kind: "task",
  title: `标题 ${id}`,
  who: { roleName: "ownward Owner", project: "internal", roleId: "owner-internal" },
  column,
  reason: "",
  pending: 0,
  nodes: [],
  conclusion: "",
  lastAt: 1_000,
  links: { sessionId: id },
  seen: false,
  fresh: false,
  acts: [],
  ...over,
});

const recentRow = (id: string, over: Partial<DevRecentItem> = {}): DevRecentItem => ({
  id,
  project: "internal",
  title: `历史 ${id}`,
  askTitle: `原话 ${id}`,
  roleName: "ownward Owner",
  roleId: "owner-internal",
  providerId: "claude",
  status: "exited",
  exitCode: 0,
  uncertain: false,
  runnerState: { pending: [], turn: "idle" },
  startedAt: "2026-11-01T00:00:00Z",
  lastAt: 500,
  msgs: 4,
  last: "已完成",
  ...over,
});

describe("V4 侧栏二级分组模型（状态 / 项目）", () => {
  test("状态视角：空组自动隐藏；活跃人工项不截断 10 条；已完成·更早 与 自动例行 默认折叠；自动任务待批置顶进需要你", () => {
    const autoNeeds = item("auto-err", "needs-you", { automated: true, failed: true, reason: "巡检失败", lastAt: 9_000 });
    const humanNeeds = item("need-1", "needs-you", { pending: 1, reason: "待批准", lastAt: 8_000 });
    const activeTwelve = Array.from({ length: 12 }, (_, i) =>
      item(`act-${i}`, i < 6 ? "running" : "done", { seen: false, lastAt: 5_000 - i }),
    );
    const doneSeen = item("done-1", "done", { seen: true, lastAt: 2_000 });
    const autoOk = item("auto-ok", "done", { automated: true, seen: false, lastAt: 3_000 });

    const groups = buildSidebarGroups([autoNeeds, humanNeeds, ...activeTwelve, doneSeen, autoOk], "status");
    expect(groups.map((g) => [g.key, g.label, g.collapsible, g.defaultOpen, g.items.length])).toEqual([
      ["needs-you", "需要你", true, true, 2],
      ["active", "活跃事项", true, true, 12],
      ["done", "已完成 · 更早", true, false, 1],
      ["auto", "自动例行", true, false, 1],
    ]);
    // 进行中排在待看前面
    expect(groups[1]!.items.slice(0, 6).every((x) => x.column === "running")).toBe(true);
    expect(groups[1]!.items.slice(6).every((x) => x.column === "done" && !x.seen)).toBe(true);

    // 只有活跃项时：需要你 / 已完成·更早 / 自动例行 三个空组全部隐藏
    const onlyActive = buildSidebarGroups([activeTwelve[0]!], "status");
    expect(onlyActive.map((g) => g.key)).toEqual(["active"]);
  });

  test("按需合并 /api/dev/recent：排除 role-main、不重复已有卡，分别汇入 已完成·更早 与 自动例行", () => {
    const board = [
      item("t1#2", "done", { kind: "thread", seen: false, links: { sessionId: "t1", threadIndex: 2 }, lastAt: 4_000 }),
      item("done-recent", "done", { seen: true, lastAt: 3_000 }),
    ];
    const recent = [
      recentRow("t1", { lastAt: 3_900 }),
      recentRow("role-shell", { kind: "role-main", lastAt: 3_800 }),
      recentRow("old-human-1", { lastAt: 800 }),
      recentRow("old-human-2", { lastAt: 700 }),
      recentRow("old-auto-1", { automated: true, lastAt: 600 }),
    ];

    // 未点开二级组前（includeHistory = false）：不并入 recent
    const coldPool = mergeSidebarPool(board, recent, false);
    expect(buildSidebarGroups(coldPool, "status").map((g) => [g.key, g.items.map((x) => x.id)])).toEqual([
      ["active", ["t1#2"]],
      ["done", ["done-recent"]],
    ]);

    // 点开后（includeHistory = true）：合并更早人工与自动历史
    const warmPool = mergeSidebarPool(board, recent, true);
    const warmGroups = buildSidebarGroups(warmPool, "status");
    expect(warmGroups.map((g) => [g.key, g.items.map((x) => x.id)])).toEqual([
      ["active", ["t1#2"]],
      ["done", ["done-recent", "old-human-1", "old-human-2"]],
      ["auto", ["old-auto-1"]],
    ]);
  });

  test("项目视角：按最近活跃排序二级折叠组，组内按紧急度排序；历史遗留 role 值安全回退到状态分组", () => {
    const items = [
      item("w1", "done", { seen: true, who: { roleName: "workspace Owner", project: "workspace" }, lastAt: 9_000 }),
      item("i1", "done", { seen: true, who: { roleName: "ownward Owner", project: "internal" }, lastAt: 2_000 }),
      item("i2", "needs-you", { pending: 1, who: { roleName: "ownward Owner", project: "internal" }, lastAt: 5_000 }),
      item("u1", "running", { who: { roleName: "", project: "" }, lastAt: 1_000 }),
    ];

    const projGroups = buildSidebarGroups(items, "project");
    expect(projGroups.map((g) => [g.key, g.label, g.items.map((x) => x.id), g.attentionCount, g.runningCount])).toEqual([
      ["project:workspace", "workspace", ["w1"], 0, 0],
      ["project:internal", "internal", ["i2", "i1"], 1, 0],
      [`project:${NO_PROJECT}`, NO_PROJECT, ["u1"], 0, 1],
    ]);
    expect(projGroups.every((g) => g.collapsible && !g.defaultOpen)).toBe(true);

    const legacyFallback = buildSidebarGroups(items, "role" as never);
    expect(legacyFallback.map((g) => g.key)).toEqual(["needs-you", "active", "done"]);
  });

  test("当前选中事项保底可见：深链 / ⌘K 打开折叠组内、分页上限之后或超远期历史项时，定位对应组且不裁丢", () => {
    const manyDone = Array.from({ length: SIDEBAR_PAGE_SIZE + 6 }, (_, i) =>
      item(`d-${i}`, "done", { seen: true, lastAt: 1_000 - i }),
    );
    const deepSelected = item("ancient-search-hit", "done", { seen: true, lastAt: 10, who: { roleName: "erp Owner", project: "erp" } });
    const archivedSelected = item("archived-hit", "done", { seen: true, lastAt: 5 });

    const pool = mergeSidebarPool(manyDone, [], false, deepSelected, (id) => id === "archived-hit");
    expect(pool.some((x) => x.id === "ancient-search-hit")).toBe(true);
    expect(mergeSidebarPool(manyDone, [], false, archivedSelected, (id) => id === "archived-hit").some((x) => x.id === "archived-hit")).toBe(false);

    const statusGroups = buildSidebarGroups(pool, "status", "ancient-search-hit");
    const hit = groupContainingItem(statusGroups, "ancient-search-hit");
    expect(hit?.key).toBe("done");

    // 展开态下即使排在第 27 位（超过默认 20 条分页），也会自动扩窗包含当前选中项
    const expandedSlice = sliceVisibleGroupItems(hit!, true, SIDEBAR_PAGE_SIZE, "ancient-search-hit");
    expect(expandedSlice.shown.at(-1)?.id).toBe("ancient-search-hit");
    expect(expandedSlice.remaining).toBe(0);

    // 未选中超页项时按 SIDEBAR_PAGE_SIZE 分批，剩余条数准确回报
    const pagedSlice = sliceVisibleGroupItems(hit!, true, SIDEBAR_PAGE_SIZE, null);
    expect(pagedSlice.shown.length).toBe(SIDEBAR_PAGE_SIZE);
    expect(pagedSlice.remaining).toBe(7);

    // 若用户手动把该组折起，当前正在查看的那一条仍保底露出
    const collapsedSlice = sliceVisibleGroupItems(hit!, false, SIDEBAR_PAGE_SIZE, "ancient-search-hit");
    expect(collapsedSlice.shown.map((x) => x.id)).toEqual(["ancient-search-hit"]);
  });
});
