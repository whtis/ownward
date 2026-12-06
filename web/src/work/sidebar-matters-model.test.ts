import { describe, expect, test } from "bun:test";
import type { DevRecentItem } from "../types.ts";
import { NO_PROJECT, type WorkItemX } from "./list-model.ts";
import {
  buildSidebarGroups,
  groupContainingItem,
  hasActiveSubtask,
  isAssistantMatter,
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

  test("TIS.ME 未派工事卡（kind=ask）全量统一进入侧栏生命周期，且项目视角统一归入专属主助手分组", async () => {
    const { setAssistantName } = await import("../state/assistant-name.ts");
    setAssistantName("TIS.ME");
    try {
      const askNeeds = item("as:u-ask", "needs-you", { kind: "ask", reason: "等你回答", who: { roleName: "Ownward", project: "" }, links: { sessionId: "" }, lastAt: 9_000 });
      const askRun = item("as:u-run", "running", { kind: "ask", reason: "本轮正在处理", who: { roleName: "Ownward", project: "" }, links: { sessionId: "" }, lastAt: 8_000 });
      const askUnread = item("as:u-new", "done", { kind: "ask", seen: false, acts: ["seen"], who: { roleName: "Ownward", project: "" }, links: { sessionId: "" }, lastAt: 7_000 });
      const askSettled = item("as:u-done", "done", { kind: "ask", seen: true, acts: ["seen"], who: { roleName: "Ownward", project: "" }, links: { sessionId: "" }, lastAt: 3_000 });
      const olderAsk = item("as:u-ancient", "done", { kind: "ask", seen: true, acts: ["seen"], who: { roleName: "Ownward", project: "" }, links: { sessionId: "" }, lastAt: 400 });
      const repoTask = item("t-repo", "running", { who: { roleName: "ownward Owner", project: "internal" }, lastAt: 6_000 });

      const pool = mergeSidebarPool([askNeeds, askRun, askUnread, askSettled, repoTask], [], true, null, undefined, [olderAsk]);
      const statusGroups = buildSidebarGroups(pool, "status");
      expect(statusGroups.map((g) => [g.key, g.items.map((x) => x.id)])).toEqual([
        ["needs-you", ["as:u-ask"]],
        ["active", ["as:u-run", "t-repo", "as:u-new"]],
        ["done", ["as:u-done", "as:u-ancient"]],
      ]);

      const projectGroups = buildSidebarGroups(pool, "project");
      expect(projectGroups.map((g) => [g.key, g.label, g.items.map((x) => x.id)])).toEqual([
        ["project:TIS.ME", "TIS.ME", ["as:u-ask", "as:u-run", "as:u-new", "as:u-done", "as:u-ancient"]],
        ["project:internal", "internal", ["t-repo"]],
      ]);
      expect(statusGroups.flatMap((g) => g.items).filter(isAssistantMatter).map((x) => x.id)).toEqual([
        "as:u-ask", "as:u-run", "as:u-new", "as:u-done", "as:u-ancient",
      ]);
      expect(isAssistantMatter(repoTask)).toBe(false);
    } finally {
      setAssistantName("Ownward");
    }
  });

  test("isAssistantMatter 与历史合并：精准识别 TIS.ME 事卡与派发任务（含更早历史 recent），排除普通直派、外部接管、PR 与自动例行", () => {
    const tisTask = item("tis-1", "running", { fromAssistant: true });
    const tisThread = item("tis-1#2", "done", { kind: "thread", fromAssistant: true });
    const askCard = item("as:u-1", "needs-you", { kind: "ask" });
    const directTask = item("direct-1", "running");
    const adoptedTask = item("adopt-1", "done", { title: "接管 agy：排查问题" });
    const autoTask = item("auto-1", "done", { automated: true, fromAssistant: true });
    const prCard = item("pr:ownward/internal#9", "needs-you", { kind: "pr" });

    expect(isAssistantMatter(tisTask)).toBe(true);
    expect(isAssistantMatter(tisThread)).toBe(true);
    expect(isAssistantMatter(askCard)).toBe(true);
    expect(isAssistantMatter(directTask)).toBe(false);
    expect(isAssistantMatter(adoptedTask)).toBe(false);
    expect(isAssistantMatter(autoTask)).toBe(false);
    expect(isAssistantMatter(prCard)).toBe(false);

    const pool = mergeSidebarPool(
      [tisTask, directTask],
      [
        recentRow("tis-old", { fromAssistant: true, lastAt: 400 }),
        recentRow("direct-old", { lastAt: 300 }),
        recentRow("auto-old", { automated: true, fromAssistant: true, lastAt: 200 }),
      ],
      true,
    );
    const byId = Object.fromEntries(pool.map((x) => [x.id, isAssistantMatter(x)]));
    expect(byId).toEqual({
      "tis-1": true,
      "direct-1": false,
      "tis-old": true,
      "direct-old": false,
      "auto-old": false,
    });
  });

  test("协作子任务挂载在父事项下：同组与跨项目子任务不再静默吞掉；needs-you 独立置顶；不把活跃子任务吸进已折叠的已完成组", () => {
    const collabActive = { rootTaskId: "p-run", total: 3, running: 1, needsAttention: 0, reported: 2 };
    const pRun = item("p-run", "running", { who: { roleName: "ownward Owner", project: "internal" }, lastAt: 9_000, collaboration: collabActive });
    const cUnread = item("c-unread", "done", { seen: false, who: { roleName: "public Owner", project: "public" }, lastAt: 8_500, collaboration: collabActive });
    const cRead = item("c-read", "done", { seen: true, who: { roleName: "public Owner", project: "public" }, lastAt: 8_000, collaboration: collabActive });

    // 父已进已完成，但子仍有未读结果：子保留在活跃事项顶层，不吸进默认折叠的 done 组
    const collabOrphan = { rootTaskId: "p-done", total: 2, running: 0, needsAttention: 0, reported: 1 };
    const pDone = item("p-done", "done", { seen: true, lastAt: 5_000, collaboration: collabOrphan });
    const cActiveUnderDone = item("c-active", "done", { seen: false, lastAt: 5_500, collaboration: collabOrphan });

    // 子任务需要你：永远留在 needs-you 顶层置顶
    const collabWait = { rootTaskId: "p-wait", total: 2, running: 0, needsAttention: 1, reported: 0 };
    const pWait = item("p-wait", "running", { lastAt: 7_000, collaboration: collabWait });
    const cNeed = item("c-need", "needs-you", { pending: 1, reason: "待批准", lastAt: 7_500, collaboration: collabWait });

    const pool = [pRun, cUnread, cRead, pDone, cActiveUnderDone, pWait, cNeed];
    const statusGroups = buildSidebarGroups(pool, "status", "c-unread");

    const needs = statusGroups.find((g) => g.key === "needs-you")!;
    expect(needs.items.map((x) => x.id)).toEqual(["c-need"]);

    const active = statusGroups.find((g) => g.key === "active")!;
    expect(active.items.map((x) => x.id)).toEqual(["p-run", "p-wait", "c-active"]);
    expect(active.childrenByRoot?.["p-run"]?.map((x) => x.id)).toEqual(["c-unread", "c-read"]);
    expect(hasActiveSubtask(active.childrenByRoot!["p-run"]!)).toBe(true);
    expect(hasActiveSubtask([cRead])).toBe(false);

    // c-read 已被 p-run 收纳，不在 done 组重复列出
    const done = statusGroups.find((g) => g.key === "done")!;
    expect(done.items.map((x) => x.id)).toEqual(["p-done"]);

    // 定位与折叠保底能命中挂载的子任务
    expect(groupContainingItem(statusGroups, "c-unread")?.key).toBe("active");
    expect(sliceVisibleGroupItems(active, false, SIDEBAR_PAGE_SIZE, "c-unread").shown.map((x) => x.id)).toEqual(["p-run"]);

    // 项目视角下跨项目子任务（internal → public）挂在父事项下不丢失
    const projGroups = buildSidebarGroups([pRun, cUnread], "project", "c-unread");
    expect(projGroups.map((g) => g.key)).toEqual(["project:internal"]);
    expect(projGroups[0]!.childrenByRoot?.["p-run"]?.map((x) => x.id)).toEqual(["c-unread"]);
    expect(groupContainingItem(projGroups, "c-unread")?.key).toBe("project:internal");
  });
});
