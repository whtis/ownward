import { describe, expect, test } from "bun:test";
import { pendingRequestedAtMap, sidebarPendingProjection } from "./triage-model.ts";
import type { DecisionView, DevRecentItem } from "../types.ts";
import { NO_PROJECT, type WorkItemX } from "./list-model.ts";
import {
  aggregateSubtasksSignal,
  buildSidebarGroups,
  countPendingAttention,
  countPlainUnread,
  countUnreadAttention,
  effectiveParentSignal,
  filterSidebarPool,
  groupContainingItem,
  hasActiveSubtask,
  hiddenProjects,
  IDLE_ARCHIVE_DAYS,
  idleArchiveCandidates,
  isAssistantMatter,
  isPendingAttentionItem,
  isPlainUnreadItem,
  isRoomMatter,
  mergeSidebarPool,
  plainUnreadIdsOf,
  scopeSidebarPool,
  sidebarBatchTargets,
  SIDEBAR_PAGE_SIZE,
  SIDEBAR_PIN_CAP,
  sidebarRowSignal,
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

test("多选区分归档目标和未读工作项，同会话多轮只归档一次，保留助手与协作室 ID", () => {
  const shared = { sessionId: "task-a" };
  const first = item("turn-1", "done", { links: shared, acts: ["seen"] });
  const second = item("turn-2", "done", { links: shared, seen: true });
  const ask = item("as:question", "done", { kind: "ask", acts: ["seen"], links: { sessionId: "dispatcher" } });
  const room = item("room:group", "done", { links: { sessionId: "seat" } });
  const rest = item("other", "done", { acts: ["seen"] });
  const chosen = [first, second, ask, room];
  const pool = [...chosen, rest];
  expect(sidebarBatchTargets(pool, chosen, plainUnreadIdsOf(pool))).toEqual({
    archiveIds: ["task-a", "as:question", "room:group"], readIds: ["turn-1", "as:question"], skipped: 0,
  });
});

test("批量归档检查筛选外的进行中轮次、待处理子任务和未读失败，子行不能独立归档", () => {
  const shared = { sessionId: "task-a" };
  const parent = item("root", "done", { seen: true });
  const child = item("child", "needs-you", { pending: 1, collaboration: {
    rootTaskId: parent.id, total: 2, running: 0, needsAttention: 1, reported: 1,
  } });
  const done = item("old", "done", { links: shared, seen: true });
  const busy = item("new", "running", { links: shared });
  const failed = item("failed", "needs-you", { failed: true });
  const roleTurn = item("main#1", "done", { kind: "thread", links: { sessionId: "main" }, seen: true });
  const selected = [parent, done, failed, roleTurn];
  expect(sidebarBatchTargets([...selected, busy, child], selected, [])).toEqual({
    archiveIds: [], readIds: [], skipped: 4,
  });
  const finished = { ...child, column: "done" as const, pending: 0, collaboration: { ...child.collaboration!, needsAttention: 0 } };
  expect(sidebarBatchTargets([parent, finished], [finished], [finished.id])).toEqual({
    archiveIds: [], readIds: ["child"], skipped: 1,
  });
});

test("隐藏项目只影响普通项目组，置顶、选中、待处理与主助手仍可见", () => {
  const first = item("first", "done", { lastAt: 100, seen: true });
  const pin = item("pin", "done", { lastAt: 60, seen: true });
  const ask = item("as:main", "done", { kind: "ask", lastAt: 10 });
  const pool = [first, pin, ask];
  const groups = buildSidebarGroups(pool, "project", null, { pinned: [{ kind: "task", ref: pin.id, pinnedAt: 50 }] });
  const dismissed = Object.fromEntries(groups.map((g) => [g.label, 100]));
  expect([...hiddenProjects(pool, groups, null, dismissed)]).toEqual(["internal"]);
  expect(hiddenProjects(pool, groups, groupContainingItem(groups, "first"), dismissed).size).toBe(0);
  expect(hiddenProjects([first, { ...pin, lastAt: 101 }], groups, null, dismissed).size).toBe(0);
  const special = [item("special", "done", { who: { project: "constructor", roleName: "" } })];
  expect(hiddenProjects(special, buildSidebarGroups(special, "project"), null, {}).size).toBe(0);
  const waiting = [item("approval", "needs-you", { pending: 1, lastAt: 90 })];
  expect(hiddenProjects(waiting, buildSidebarGroups(waiting, "project"), null, dismissed).size).toBe(0);
});

test("跨项目子任务更新或出错时父组不隐藏，过期未读失败仍按待处理计数", () => {
  const collaboration = { rootTaskId: "parent", total: 2, running: 0, needsAttention: 0, reported: 1 };
  const parent = item("parent", "done", { lastAt: 50, seen: true, collaboration });
  const child = item("child", "done", { lastAt: 101, seen: true, collaboration, who: { roleName: "B", project: "other" } });
  const failed = item("failed", "done", { failed: true, seen: false, lastAt: 80 });
  for (const pool of [[failed], [parent, child], [parent, { ...child, lastAt: 80, failed: true, seen: false }]]) {
    const groups = buildSidebarGroups(pool, "project");
    expect(groups[0]!.attentionCount).toBe(pool.some((it) => it.failed) ? 1 : 0);
    expect(hiddenProjects(pool, groups, null, { internal: 100 }).size).toBe(0);
  }
});

describe("V4 侧栏三分类模型（Y 原行稳态 × 状态 / 项目）", () => {
  test("状态视角：空组自动隐藏；统一「工作中」涵盖待处理/进行中/未读/已读与异常自动任务（按时间稳态排序不跳组）；自动例行默认折叠", () => {
    const autoNeeds = item("auto-err", "needs-you", { automated: true, failed: true, reason: "巡检失败", lastAt: 9_000 });
    const humanNeeds = item("need-1", "needs-you", { pending: 1, reason: "待批准", lastAt: 8_000 });
    const activeTwelve = Array.from({ length: 12 }, (_, i) =>
      item(`act-${i}`, i < 6 ? "running" : "done", { seen: false, lastAt: 5_000 - i }),
    );
    const doneSeen = item("done-1", "done", { seen: true, lastAt: 2_000 });
    const autoOk = item("auto-ok", "done", { automated: true, seen: false, lastAt: 3_000 });

    const groups = buildSidebarGroups([autoNeeds, humanNeeds, ...activeTwelve, doneSeen, autoOk], "status");
    expect(groups.map((g) => [g.key, g.label, g.collapsible, g.defaultOpen, g.items.length])).toEqual([
      ["working", "工作中", true, true, 15],
      ["auto", "自动例行", true, false, 1],
    ]);
    // 工作中按最近活跃时间稳态排序（原行更新不跳组），计数准确回报待处理与进行中
    expect(groups[0]!.items[0]!.id).toBe("auto-err");
    expect(groups[0]!.items[1]!.id).toBe("need-1");
    expect(groups[0]!.items.at(-1)!.id).toBe("done-1");
    expect(groups[0]!.attentionCount).toBe(2);
    expect(groups[0]!.runningCount).toBe(6);

    // 只有人工项时：置顶与自动例行均隐藏
    const onlyActive = buildSidebarGroups([activeTwelve[0]!], "status");
    expect(onlyActive.map((g) => g.key)).toEqual(["working"]);
  });

  test("按需合并 /api/dev/recent：排除 role-main、不重复已有卡，分别汇入「工作中」与「自动例行」", () => {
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

    // 未合并历史前（includeHistory = false）：不并入 recent
    const coldPool = mergeSidebarPool(board, recent, false);
    expect(buildSidebarGroups(coldPool, "status").map((g) => [g.key, g.items.map((x) => x.id)])).toEqual([
      ["working", ["t1#2", "done-recent"]],
    ]);

    // 合并历史后（includeHistory = true）：未归档的更早人工进入工作中，自动历史进入自动例行
    const warmPool = mergeSidebarPool(board, recent, true);
    const warmGroups = buildSidebarGroups(warmPool, "status");
    expect(warmGroups.map((g) => [g.key, g.items.map((x) => x.id)])).toEqual([
      ["working", ["t1#2", "done-recent", "old-human-1", "old-human-2"]],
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
    expect(legacyFallback.map((g) => g.key)).toEqual(["working"]);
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
    expect(hit?.key).toBe("working");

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

  test("TIS.ME 未派工事卡（kind=ask）与角色会话在「工作中」全话题平权，项目视角归入专属主助手分组", async () => {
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
        ["working", ["as:u-ask", "as:u-run", "as:u-new", "t-repo", "as:u-done", "as:u-ancient"]],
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

  test("协作子任务挂载在父事项下：统一「工作中」与「待处理」筛选均保留完整父子层级树", () => {
    const collabActive = { rootTaskId: "p-run", total: 3, running: 1, needsAttention: 0, reported: 2 };
    const pRun = item("p-run", "running", { who: { roleName: "ownward Owner", project: "internal" }, lastAt: 9_000, collaboration: collabActive });
    const cUnread = item("c-unread", "done", { seen: false, who: { roleName: "public Owner", project: "public" }, lastAt: 8_500, collaboration: collabActive });
    const cRead = item("c-read", "done", { seen: true, who: { roleName: "public Owner", project: "public" }, lastAt: 8_000, collaboration: collabActive });

    const collabOrphan = { rootTaskId: "p-done", total: 2, running: 0, needsAttention: 0, reported: 1 };
    const pDone = item("p-done", "done", { seen: true, lastAt: 5_000, collaboration: collabOrphan });
    const cActiveUnderDone = item("c-active", "done", { seen: false, lastAt: 5_500, collaboration: collabOrphan });

    // 子任务需要你：父任务作为树根保留父子层级，弹卡子任务挂载其下
    const collabWait = { rootTaskId: "p-wait", total: 2, running: 0, needsAttention: 1, reported: 0 };
    const pWait = item("p-wait", "running", { lastAt: 7_000, collaboration: collabWait });
    const cNeed = item("c-need", "needs-you", { pending: 1, reason: "待批准", lastAt: 7_500, collaboration: collabWait });

    const pool = [pRun, cUnread, cRead, pDone, cActiveUnderDone, pWait, cNeed];
    const statusGroups = buildSidebarGroups(pool, "status", "c-unread");

    const working = statusGroups.find((g) => g.key === "working")!;
    expect(working.items.map((x) => x.id)).toEqual(["p-run", "p-wait", "p-done"]);
    expect(working.childrenByRoot?.["p-run"]?.map((x) => x.id)).toEqual(["c-unread", "c-read"]);
    expect(working.childrenByRoot?.["p-wait"]?.map((x) => x.id)).toEqual(["c-need"]);
    expect(working.childrenByRoot?.["p-done"]?.map((x) => x.id)).toEqual(["c-active"]);
    expect(working.attentionCount).toBe(1);
    expect(hasActiveSubtask(working.childrenByRoot!["p-run"]!)).toBe(true);
    expect(hasActiveSubtask([cRead])).toBe(false);

    // 切到「待处理」筛选：保留含待处理子任务的父树根，弹卡子任务仍缩进挂在父任务下不脱离层级
    const pendingPool = filterSidebarPool(pool, "pending");
    const pendingGroups = buildSidebarGroups(pendingPool, "status", null, { pendingOnly: true });
    expect(pendingGroups.map((g) => [g.key, g.label, g.items.map((x) => x.id)])).toEqual([
      ["working", "待处理", ["p-wait"]],
    ]);
    expect(pendingGroups[0]!.childrenByRoot?.["p-wait"]?.map((x) => x.id)).toEqual(["c-need"]);
    expect(pendingGroups[0]!.attentionCount).toBe(1);

    // 定位与折叠保底能命中挂载的子任务
    expect(groupContainingItem(statusGroups, "c-unread")?.key).toBe("working");
    expect(groupContainingItem(statusGroups, "c-need")?.key).toBe("working");
    expect(sliceVisibleGroupItems(working, false, SIDEBAR_PAGE_SIZE, "c-unread").shown.map((x) => x.id)).toEqual(["p-run"]);

    // 项目视角下跨项目子任务（internal → public）挂在父事项下不丢失
    const projGroups = buildSidebarGroups([pRun, cUnread], "project", "c-unread");
    expect(projGroups.map((g) => g.key)).toEqual(["project:internal"]);
    expect(projGroups[0]!.childrenByRoot?.["p-run"]?.map((x) => x.id)).toEqual(["c-unread"]);
    expect(groupContainingItem(projGroups, "c-unread")?.key).toBe("project:internal");
  });

  test("子任务单独命中时保留，读过的会话有新进展时重新出现在未读中", () => {
    const collaboration = { rootTaskId: "parent", total: 2, running: 0, needsAttention: 0, reported: 1 };
    const parent = item("parent", "done", { seen: true, collaboration });
    const child = item("child", "done", { seen: true, collaboration, acts: ["seen"] });
    expect(filterSidebarPool([parent, child], "unread")).toEqual([]);

    const updated = { ...child, seen: false, lastAt: child.lastAt + 1 };
    const unread = filterSidebarPool([parent, updated], "unread");
    expect(plainUnreadIdsOf(unread)).toEqual(["child"]);
    expect(buildSidebarGroups(unread, "status", null, { unreadOnly: true })[0]?.items.map((it) => it.id)).toEqual(["child"]);
  });

  test("协作室识别、侧栏筛查过滤与只看协作室时默认展开工作与项目组", () => {
    const roomDone = item("room:rm-done", "done", {
      seen: true,
      lastAt: 6_000,
      room: { id: "rm-done", stage: "done", status: "done", activeSeat: null, participantCount: 1, autoHops: 0, maxAutoHops: 6 },
    });
    const roomRun = item("room:rm-run", "running", {
      lastAt: 8_000,
      room: { id: "rm-run", stage: "dev", status: "running", activeSeat: "dev", participantCount: 2, autoHops: 1, maxAutoHops: 6 },
    });
    const normalTask = item("task-1", "running", { lastAt: 9_000 });

    expect(isRoomMatter(roomDone)).toBe(true);
    expect(isRoomMatter(normalTask)).toBe(false);
    expect(filterSidebarPool([roomDone, roomRun, normalTask], "all").map((x) => x.id)).toEqual(["room:rm-done", "room:rm-run", "task-1"]);
    expect(filterSidebarPool([roomDone, roomRun, normalTask], "room").map((x) => x.id)).toEqual(["room:rm-done", "room:rm-run"]);

    const roomOnlyPool = filterSidebarPool([roomDone, roomRun, normalTask], "room");
    const statusExpanded = buildSidebarGroups(roomOnlyPool, "status", null, { expandAll: true });
    expect(statusExpanded.find((g) => g.key === "working")?.defaultOpen).toBe(true);
    expect(statusExpanded.find((g) => g.key === "working")?.items.map((x) => x.id)).toEqual(["room:rm-run", "room:rm-done"]);
    const projectExpanded = buildSidebarGroups(roomOnlyPool, "project", null, { expandAll: true });
    expect(projectExpanded.every((g) => g.defaultOpen)).toBe(true);
  });

  test("顶部置顶区：状态与项目视角均稳居顶部、严格去重、滑出 3 天窗口用快照兜底、默认软上限 5 条；PR 彻底移出侧栏", () => {
    const needPin = item("p-need", "needs-you", { pending: 1, reason: "待批准", lastAt: 9_000 });
    const runPin = item("p-run", "running", { lastAt: 8_000 });
    const normalNeed = item("other-need", "needs-you", { pending: 1, reason: "待批准", lastAt: 7_000 });
    const prAged = item("pr:o/r#1", "done", { kind: "pr", aged: "pr", seen: false, reason: "请你 Review", lastAt: 6_000 });
    const pins = [
      { kind: "task" as const, ref: "p-run", title: "运行中", pinnedAt: 100 },
      { kind: "task" as const, ref: "p-need", title: "待批准置顶", pinnedAt: 200 },
      { kind: "task" as const, ref: "old-1", title: "历史置顶 1", project: "internal", pinnedAt: 190 },
      { kind: "task" as const, ref: "old-2", title: "历史置顶 2", project: "internal", pinnedAt: 180 },
      { kind: "cc" as const, ref: "cc-ext", title: "旁观置顶", project: "ext", pinnedAt: 170 },
      { kind: "room" as const, ref: "rm-9", title: "协作室置顶", project: "internal", pinnedAt: 160 },
    ];
    const pool = mergeSidebarPool([needPin, runPin, normalNeed, prAged], [], false);
    expect(pool.some((x) => x.kind === "pr")).toBe(false);

    const groups = buildSidebarGroups(pool, "status", null, { pinned: pins });
    expect(groups.map((g) => g.key)).toEqual(["pinned", "working"]);
    const pinGroup = groups[0]!;
    expect(pinGroup.items.map((x) => x.id)).toEqual(["p-need", "old-1", "old-2", "cc:cc-ext", "room:rm-9", "p-run"]);
    expect(pinGroup.attentionCount).toBe(1);
    expect(pinGroup.runningCount).toBe(1);
    // 软上限 5 条
    const sliced = sliceVisibleGroupItems(pinGroup, true);
    expect(sliced.shown.length).toBe(SIDEBAR_PIN_CAP);
    expect(sliced.remaining).toBe(1);
    // 下方「工作中」严格去重（p-need / p-run 不重复出现）
    expect(groups[1]!.items.map((x) => x.id)).toEqual(["other-need"]);

    // 项目视角同样保留顶部置顶区并严格去重
    const projGroups = buildSidebarGroups([needPin, runPin, normalNeed], "project", null, { pinned: pins.slice(0, 2) });
    expect(projGroups.map((g) => g.key)).toEqual(["pinned", "project:internal"]);
    expect(projGroups[0]!.items.map((x) => x.id)).toEqual(["p-need", "p-run"]);
    expect(projGroups[1]!.items.map((x) => x.id)).toEqual(["other-need"]);
  });

  test("「待处理」筛选两级分层排序 + PR 彻底不进待处理 + 协作父子树保层级不扁平分裂", () => {
    const oldApproval = item("approve-old", "needs-you", { pending: 1, reason: "待批准", lastAt: 5_000 });
    const newApproval = item("approve-new", "needs-you", { pending: 1, reason: "待批准", lastAt: 8_000 });
    const recentFail = item("fail-new", "needs-you", { failed: true, reason: "失败", lastAt: 9_500 });
    const olderFail = item("fail-old", "needs-you", { failed: true, automated: true, reason: "巡检失败", lastAt: 7_000 });
    const prRed = item("pr:o/r#8", "needs-you", { kind: "pr", reason: "我的 PR：CI 没过", lastAt: 9_900 });
    const reqAt = new Map<string, number>([
      ["approve-old", 1_000],
      ["approve-new", 4_000],
    ]);

    // 协作父任务本身未弹卡、仅子任务待审批 → 父任务作为树根留在「待处理」按子任务等待时长排序，子任务缩进挂载其下，不双占也不脱离层级
    const collab = { rootTaskId: "col-root", total: 2, running: 0, needsAttention: 1, reported: 0, ownColumn: "done" as const, ownFailed: false };
    const colRoot = item("col-root", "needs-you", { pending: 0, reason: "协作有 1 项需关注", seen: false, collaboration: collab, lastAt: 6_000 });
    const colChild = item("col-child", "needs-you", { pending: 1, reason: "待批准", collaboration: collab, lastAt: 3_000 });

    const all = [newApproval, recentFail, prRed, olderFail, oldApproval, colRoot, colChild];
    const pendingPool = filterSidebarPool(all, "pending");
    const pendingGroups = buildSidebarGroups(pendingPool, "status", null, { pendingOnly: true, pendingRequestedAt: reqAt });
    const pending = pendingGroups.find((g) => g.key === "working")!;
    expect(pending.label).toBe("待处理");
    // PR 彻底排除，Tier 0 硬阻塞按等待最久升序（approve-old 1000 → col-root[col-child 3000] → approve-new 4000），Tier 1 失败按最近时间倒序
    expect(pending.items.map((x) => x.id)).toEqual(["approve-old", "col-root", "approve-new", "fail-new", "fail-old"]);
    expect(pending.childrenByRoot?.["col-root"]?.map((x) => x.id)).toEqual(["col-child"]);
    expect(pending.attentionCount).toBe(5);
  });

  test("四态层级判定、正交「待处理 N / 未读 M」计数与筛选、置顶父子聚合与一键全部已读安全边界", () => {
    const runningItem = item("r1", "running", { lastAt: 9_000 });
    const askQuestion = item("q1", "needs-you", { pending: 1, reason: "待答复", lastAt: 8_900 });
    const askConfirm = item("c1", "needs-you", { pending: 1, reason: "待批准", lastAt: 8_800 });
    const askSignoff = item("s1", "needs-you", { kind: "ask", reason: "等你拍板", lastAt: 8_750 });
    const failedAged = item("f1", "done", { failed: true, aged: "failure", seen: false, reason: "失败", acts: ["open", "seen"], lastAt: 8_700 });
    const unreadNumeric = item("u1", "done", { seen: false, unreadCount: 3, acts: ["seen"], lastAt: 8_600 });
    const unreadManual = item("u2", "done", { seen: false, manualUnread: true, acts: ["seen"], lastAt: 8_500 });
    const readItem = item("d1", "done", { seen: true, lastAt: 8_400 });
    const autoSuccess = item("a1", "done", { automated: true, seen: false, acts: ["seen"], lastAt: 8_300 });
    const prItem = item("pr:o/r#9", "needs-you", { kind: "pr", reason: "请你 Review", lastAt: 8_200 });

    // 四态映射与五类动作标精确判定，PR 绝不进入待处理
    expect(sidebarRowSignal(runningItem)).toEqual({ kind: "running" });
    expect(sidebarRowSignal(askQuestion)).toEqual({ kind: "action", label: "待回复", tone: "warn" });
    expect(sidebarRowSignal(askConfirm)).toEqual({ kind: "action", label: "待确认", tone: "warn" });
    expect(sidebarRowSignal(askSignoff)).toEqual({ kind: "action", label: "待拍板", tone: "warn" });
    expect(sidebarRowSignal(failedAged)).toEqual({ kind: "action", label: "出错", tone: "danger" });
    expect(sidebarRowSignal(unreadNumeric)).toEqual({ kind: "unread", unreadCount: 3 });
    expect(sidebarRowSignal(unreadManual)).toEqual({ kind: "unread", manualUnread: true });
    expect(sidebarRowSignal(readItem)).toEqual({ kind: "read" });
    expect(sidebarRowSignal(prItem)).toEqual({ kind: "read" });

    // 置顶父任务（已读）下挂待放行子任务 + 未读子任务 + 已读子任务
    const pinCollab = { rootTaskId: "pin-parent", total: 4, running: 0, needsAttention: 1, reported: 2, ownColumn: "done" as const, ownFailed: false };
    const pinParent = item("pin-parent", "needs-you", { seen: true, pending: 0, collaboration: pinCollab, lastAt: 9_500 });
    const pinChildNeed = item("pin-c-need", "needs-you", { pending: 1, reason: "等你拍板：放行 PR", collaboration: pinCollab, lastAt: 9_400 });
    const pinChildUnread = item("pin-c-unread", "done", { seen: false, unreadCount: 2, acts: ["seen"], collaboration: pinCollab, lastAt: 9_300 });
    const pinChildRead = item("pin-c-read", "done", { seen: true, collaboration: pinCollab, lastAt: 9_200 });
    const pinRef = [{ kind: "task" as const, ref: "pin-parent", title: "置顶父任务", pinnedAt: 10_000 }];

    const pool = [pinParent, pinChildNeed, pinChildUnread, pinChildRead, runningItem, askQuestion, askConfirm, askSignoff, failedAged, unreadNumeric, unreadManual, readItem, autoSuccess];
    const groups = buildSidebarGroups(pool, "status", null, { pinned: pinRef });
    const pinnedGroup = groups.find((g) => g.key === "pinned")!;
    // 置顶父任务收纳其全部子任务（含 needs-you 子任务），下方「工作中」不重复
    expect(pinnedGroup.items.map((x) => x.id)).toEqual(["pin-parent"]);
    expect(pinnedGroup.childrenByRoot?.["pin-parent"]?.map((x) => x.id)).toEqual(["pin-c-need", "pin-c-unread", "pin-c-read"]);
    expect(groups.find((g) => g.key === "working")!.items.map((x) => x.id)).not.toContain("pin-c-need");

    // 折叠态向上透出汇总：待处理优先于未读；去掉待处理子任务后透出未读计数；展开态各自精确呈现
    const aggAll = aggregateSubtasksSignal([pinChildNeed, pinChildUnread, pinChildRead]);
    expect(aggAll).toMatchObject({ kind: "action", actionCount: 1, actionLabel: "待放行", actionTone: "warn", unreadCount: 2 });
    expect(effectiveParentSignal({ kind: "read" }, aggAll, false)).toEqual({ kind: "action", label: "待放行", tone: "warn" });
    expect(effectiveParentSignal({ kind: "read" }, aggAll, true)).toEqual({ kind: "read" });

    const aggUnreadOnly = aggregateSubtasksSignal([pinChildUnread, pinChildRead]);
    expect(effectiveParentSignal({ kind: "read" }, aggUnreadOnly, false)).toEqual({ kind: "unread", unreadCount: 2 });
    expect(effectiveParentSignal({ kind: "read" }, aggUnreadOnly, true)).toEqual({ kind: "read" });

    // 正交计数：待处理 = pin-c-need, q1, c1, s1, f1 (5)；普通未读 = pin-c-unread, u1, u2 (3)；合计 = 8
    expect(isPendingAttentionItem(askQuestion)).toBe(true);
    expect(isPlainUnreadItem(askQuestion)).toBe(false);
    expect(isPlainUnreadItem(unreadNumeric)).toBe(true);
    expect(countPendingAttention(pool)).toBe(5);
    expect(countPlainUnread(pool)).toBe(3);
    expect(countUnreadAttention(pool)).toBe(8);

    // 「待处理」筛选仅保留明确待处理动作与含命中子任务的置顶父容器
    const pendingFiltered = filterSidebarPool(pool, "pending", { pinned: pinRef });
    const pendingGroups = buildSidebarGroups(pendingFiltered, "status", null, { pinned: pinRef, pendingOnly: true, expandAll: true });
    expect(pendingGroups.find((g) => g.key === "pinned")?.childrenByRoot?.["pin-parent"]?.map((x) => x.id)).toEqual(["pin-c-need"]);
    expect(pendingGroups.find((g) => g.key === "working")?.items.map((x) => x.id)).toEqual(["s1", "c1", "q1", "f1"]);

    // 「未读」筛选仅保留普通未读与含命中子任务的置顶父容器，严格排除待处理/已读/进行中
    const unreadFiltered = filterSidebarPool(pool, "unread", { pinned: pinRef });
    const unreadGroups = buildSidebarGroups(unreadFiltered, "status", null, { pinned: pinRef, unreadOnly: true, expandAll: true });
    expect(unreadGroups.find((g) => g.key === "pinned")?.items.map((x) => x.id)).toEqual(["pin-parent"]);
    expect(unreadGroups.find((g) => g.key === "pinned")?.childrenByRoot?.["pin-parent"]?.map((x) => x.id)).toEqual(["pin-c-unread"]);
    expect(unreadGroups.find((g) => g.key === "working")?.items.map((x) => x.id)).toEqual(["u1", "u2"]);

    // plainUnreadIdsOf：仅包含普通未读与手动未读，绝不含待处理与失败项
    expect(plainUnreadIdsOf(pool).sort()).toEqual(["pin-c-unread", "u1", "u2"]);
  });

  test("idleArchiveCandidates：筛出超过 7 天未动的闲置会话，严格跳过置顶/进行中/待处理/未读失败/自动例行/PR/旁观/子任务", () => {
    const DAY = 86_400_000;
    const now = Date.parse("2026-12-09T12:00:00Z");
    const idleOldest = item("idle-12d", "done", { seen: true, lastAt: now - 12 * DAY });
    const idleAsk = item("as:idle-8d", "done", { kind: "ask", seen: true, lastAt: now - 8 * DAY, links: { sessionId: "" } });
    const fresh6d = item("fresh-6d", "done", { seen: true, lastAt: now - 6 * DAY });
    const pinnedOld = item("pin-15d", "done", { seen: true, lastAt: now - 15 * DAY });
    const runningOld = item("run-10d", "running", { lastAt: now - 10 * DAY });
    const pendingOld = item("need-10d", "needs-you", { pending: 1, reason: "待批准", lastAt: now - 10 * DAY });
    const failedOld = item("fail-10d", "done", { failed: true, seen: false, lastAt: now - 10 * DAY });
    const autoOld = item("auto-10d", "done", { automated: true, seen: true, lastAt: now - 10 * DAY });
    const prOld = item("pr:o/r#10", "done", { kind: "pr", aged: "pr", seen: false, lastAt: now - 10 * DAY });
    const ccOld = item("cc:ext-1", "done", { seen: true, lastAt: now - 10 * DAY });
    const subCollab = { rootTaskId: "idle-12d", total: 2, running: 0, needsAttention: 0, reported: 1 };
    const subOld = item("sub-11d", "done", { seen: true, lastAt: now - 11 * DAY, collaboration: subCollab });

    const candidates = idleArchiveCandidates(
      [idleAsk, fresh6d, pinnedOld, runningOld, pendingOld, failedOld, autoOld, prOld, ccOld, subOld, idleOldest],
      [{ kind: "task", ref: "pin-15d", title: "长期置顶", pinnedAt: now - 20 * DAY }],
      now,
      IDLE_ARCHIVE_DAYS,
    );
    expect(candidates.map((x) => x.id)).toEqual(["idle-12d", "as:idle-8d"]);
  });

  test("子任务弹卡时的父子层级保持：父子同弹卡不扁平、自动父任务保层级、子失败不误染父行、项目视角与待处理筛选同样保树形、孤儿弹卡子任务不丢", () => {
    // 1) 父子同时弹卡：父任务 + 2 个弹卡子任务 + 1 个运行中子任务全部归在一棵树下，attentionCount = 3
    const bothCollab = { rootTaskId: "audit-root", total: 4, running: 1, needsAttention: 3, reported: 2, ownColumn: "needs-you" as const, ownFailed: false };
    const auditRoot = item("audit-root", "needs-you", {
      automated: true,
      pending: 1,
      reason: "等你拍板：可交付放行",
      who: { roleName: "标准巡检 Owner", project: "service-standard" },
      lastAt: 9_000,
      collaboration: bothCollab,
    });
    const auditChildPr1 = item("audit-c1", "needs-you", {
      pending: 1,
      reason: "等你拍板：可交付放行",
      who: { roleName: "协作者 Owner", project: "worker-service" },
      lastAt: 8_500,
      collaboration: bothCollab,
    });
    const auditChildPr2 = item("audit-c2", "needs-you", {
      pending: 1,
      reason: "等你拍板：可交付放行",
      who: { roleName: "协作者 Owner", project: "worker-service" },
      lastAt: 8_800,
      collaboration: bothCollab,
    });
    const auditChildRun = item("audit-c3", "running", {
      who: { roleName: "协作者 Owner", project: "worker-service" },
      lastAt: 8_900,
      collaboration: bothCollab,
    });
    const reqAt = new Map<string, number>([
      ["audit-root", 1_000],
      ["audit-c1", 2_000],
      ["audit-c2", 3_000],
    ]);

    const bothGroups = buildSidebarGroups([auditRoot, auditChildPr2, auditChildRun, auditChildPr1], "status", null, { pendingRequestedAt: reqAt });
    const bothWorking = bothGroups.find((g) => g.key === "working")!;
    expect(bothWorking.items.map((x) => x.id)).toEqual(["audit-root"]);
    // 子任务按紧急度与等待升序：audit-c1 (2000) → audit-c2 (3000) → audit-c3 (running)
    expect(bothWorking.childrenByRoot?.["audit-root"]?.map((x) => x.id)).toEqual(["audit-c1", "audit-c2", "audit-c3"]);
    expect(bothWorking.attentionCount).toBe(3);
    expect(bothWorking.runningCount).toBe(1);

    // 项目视角下跨仓库子任务仍挂在父项目树下，不裂开成两个独立项目里的扁平行
    const bothProj = buildSidebarGroups([auditRoot, auditChildPr2, auditChildRun, auditChildPr1], "project", null, { pendingRequestedAt: reqAt });
    expect(bothProj.map((g) => g.key)).toEqual(["project:service-standard"]);
    expect(bothProj[0]!.items.map((x) => x.id)).toEqual(["audit-root"]);
    expect(bothProj[0]!.childrenByRoot?.["audit-root"]?.map((x) => x.id)).toEqual(["audit-c1", "audit-c2", "audit-c3"]);
    expect(bothProj[0]!.attentionCount).toBe(3);

    // 2) 仅子任务失败而父任务健康：自动父任务升入工作中并完整保留树形，父任务自身不误标「出错」，仅在折叠时聚合子任务「出错」
    const failCollab = { rootTaskId: "fail-root", total: 2, running: 0, needsAttention: 1, reported: 0, ownColumn: "done" as const, ownFailed: false, ownSeen: true };
    const failRoot = item("fail-root", "needs-you", {
      automated: true,
      pending: 0,
      failed: true,
      seen: false,
      reason: "协作有 1 项需关注",
      collaboration: failCollab,
      lastAt: 7_000,
    });
    const failChild = item("fail-child", "needs-you", {
      failed: true,
      seen: false,
      reason: "执行失败",
      collaboration: failCollab,
      lastAt: 7_100,
    });
    const orphanChild = item("orphan-need", "needs-you", {
      pending: 1,
      reason: "待批准",
      collaboration: { rootTaskId: "missing-root", total: 2, running: 0, needsAttention: 1, reported: 0 },
      lastAt: 6_000,
    });

    const failPool = [failRoot, failChild, orphanChild];
    // 待处理筛选模式下：含待处理子任务的非置顶自动父任务同样保留为父容器，子任务挂在树下不脱轨；orphanChild(Tier 0) 排在 fail-root(Tier 1) 前
    const pendingFailPool = filterSidebarPool(failPool, "pending");
    const pendingFailGroups = buildSidebarGroups(pendingFailPool, "status", null, { pendingOnly: true, expandAll: true });
    const pendingFail = pendingFailGroups.find((g) => g.key === "working")!;
    expect(pendingFail.items.map((x) => x.id)).toEqual(["orphan-need", "fail-root"]);
    expect(pendingFail.childrenByRoot?.["fail-root"]?.map((x) => x.id)).toEqual(["fail-child"]);
    expect(pendingFail.attentionCount).toBe(2);

    // 父任务展开时 ownSig 留白（不误标出错），子任务精确标「出错」，折叠时父任务向上透出「出错」
    const delegated = new Set(["fail-root"]);
    const ownParentSig = sidebarRowSignal(failRoot, delegated, null, { hasVisibleChildren: true });
    expect(ownParentSig).toEqual({ kind: "read" });
    const aggFail = aggregateSubtasksSignal([failChild], delegated);
    expect(effectiveParentSignal(ownParentSig, aggFail, true)).toEqual({ kind: "read" });
    expect(effectiveParentSignal(ownParentSig, aggFail, false)).toEqual({ kind: "action", label: "出错", tone: "danger" });
  });

  test("scopeSidebarPool：会话范围（全部会话 / 协作室 / 外部旁观）与关注筛选（待处理 / 未读）正交组合", () => {
    const roomPending = item("room:rm-pend", "needs-you", {
      pending: 1,
      reason: "可交付放行",
      room: { id: "rm-pend", stage: "deliver", status: "ready_to_deliver", activeSeat: "owner", participantCount: 2, autoHops: 1, maxAutoHops: 6 },
      lastAt: 9_000,
    });
    const roomUnread = item("room:rm-unread", "done", {
      seen: false,
      acts: ["seen"],
      room: { id: "rm-unread", stage: "done", status: "done", activeSeat: null, participantCount: 2, autoHops: 2, maxAutoHops: 6 },
      lastAt: 8_500,
    });
    const plainUnread = item("task-unread", "done", { seen: false, acts: ["seen"], lastAt: 8_000 });
    const pool = [roomPending, roomUnread, plainUnread];

    expect(scopeSidebarPool(pool, "all").map((x) => x.id)).toEqual(["room:rm-pend", "room:rm-unread", "task-unread"]);
    expect(scopeSidebarPool(pool, "observe")).toEqual([]);

    const roomScoped = scopeSidebarPool(pool, "room");
    expect(roomScoped.map((x) => x.id)).toEqual(["room:rm-pend", "room:rm-unread"]);
    expect(countPendingAttention(roomScoped)).toBe(1);
    expect(countPlainUnread(roomScoped)).toBe(1);
    expect(filterSidebarPool(roomScoped, "pending").map((x) => x.id)).toEqual(["room:rm-pend"]);
    expect(filterSidebarPool(roomScoped, "unread").map((x) => x.id)).toEqual(["room:rm-unread"]);
    expect(plainUnreadIdsOf(roomScoped)).toEqual(["room:rm-unread"]);
  });

  test("协作室归档边界：mergeSidebarPool 按 room:<id> 判归档不误读 devTaskId，idleArchiveCandidates 跳过待交付/熔断协作室", () => {
    const oldMs = Date.now() - (IDLE_ARCHIVE_DAYS + 3) * 86_400_000;
    const activeRoom = item("room:rm-keep", "done", {
      seen: true,
      links: { sessionId: "dev-task-archived" },
      room: { id: "rm-keep", stage: "dev", status: "waiting_human", activeSeat: null, participantCount: 2, autoHops: 0, maxAutoHops: 6, devTaskId: "dev-task-archived" },
      lastAt: oldMs,
    });
    const deliverRoom = item("room:rm-deliver", "done", {
      seen: true,
      links: { sessionId: "dev-task-deliver" },
      room: { id: "rm-deliver", stage: "deliver", status: "ready_to_deliver", activeSeat: null, participantCount: 2, autoHops: 1, maxAutoHops: 6 },
      lastAt: oldMs,
    });
    const archivedRoom = item("room:rm-gone", "done", {
      seen: true,
      links: { sessionId: "dev-task-live" },
      room: { id: "rm-gone", stage: "done", status: "done", activeSeat: null, participantCount: 1, autoHops: 0, maxAutoHops: 6 },
      lastAt: oldMs,
    });
    // 即使 dev-task-archived 在旧归档表里，活跃协作室 rm-keep 绝不被误隐藏；而 rm-gone 按 room:<id> 正确隐藏
    const pool = mergeSidebarPool(
      [activeRoom, deliverRoom, archivedRoom],
      [],
      false,
      null,
      (id) => id === "dev-task-archived" || id === "room:rm-gone",
    );
    expect(pool.map((x) => x.id)).toEqual(["room:rm-keep", "room:rm-deliver"]);

    // 7 天闲置归档候选只包含可归档的 rm-keep，自动跳过 ready_to_deliver 协作室
    const idle = idleArchiveCandidates(pool, [], Date.now(), IDLE_ARCHIVE_DAYS);
    expect(idle.map((x) => x.id)).toEqual(["room:rm-keep"]);
  });
});

test("隐藏编排和协作席位按归属补待办，已读和运行中均可提升；不串共享会话、不重复计拍板", () => {
  const decide = (id: string, workItemId: string | null | undefined, requested: number): DecisionView => ({
    id, workItemId, taskId: "seat", sessionId: "shared", requestId: id, kind: "tool",
    state: "pending", requestedAt: new Date(requested).toISOString(), policy: null,
    subject: { toolName: "Read", brief: id },
  });
  const decisions = [
    decide("room-b", "room:alpha", 500), decide("room-a", "room:alpha", 300),
    decide("ask", "as:a", 200), decide("orphan", null, 1), decide("legacy", undefined, 900),
    { ...decide("expired", "as:b", 20), state: "expired" as const },
  ];
  const board = [
    item("room:alpha", "needs-you", { links: { sessionId: "dev" }, pending: 1, decisionIds: ["room-a"] }),
    item("as:a", "done", { kind: "ask", seen: true, links: { sessionId: "shared" } }),
    item("as:b", "running", { kind: "ask", links: { sessionId: "shared" } }),
  ];
  const pool = board.map(sidebarPendingProjection(decisions));
  expect(pool.map((it) => it.pending)).toEqual([2, 1, 0]);
  expect(pool[2]).toBe(board[2]);
  expect(board[1]?.seen).toBe(true);
  expect(countPendingAttention(pool)).toBe(2);
  expect(filterSidebarPool(pool, "pending").map((it) => it.id)).toEqual(["room:alpha", "as:a"]);
  expect(pendingRequestedAtMap(decisions)).toEqual(new Map([["room:alpha", 300], ["as:a", 200], ["shared", 900], ["seat", 900]]));
  expect(board.map(sidebarPendingProjection([]))).toEqual(board);
});
