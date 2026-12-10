import { describe, expect, test } from "bun:test";
import type { DevRecentItem } from "../types.ts";
import type { WorkItemX } from "./list-model.ts";
import {
  aggregateMobileSubtasksSignal,
  canArchiveMobileItem,
  canAutoMarkSeen,
  canMarkUnread,
  canQuickDismiss,
  countMobilePendingAttention,
  countMobilePlainUnread,
  countMobileUnreadAttention,
  effectiveMobileParentSignal,
  hasActiveSubtask,
  mobileArchiveTargetId,
  mobilePlainUnreadIds,
  mobileRowSignal,
  needsYouBadgeCount,
  quietPrItems,
  routineReports,
  v4WorkSections,
} from "./mobile-model.ts";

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
      { id: "s1", project: "erp", title: "定位登录超时", askTitle: "定位登录超时", providerId: "claude", status: "done", uncertain: false, runnerState: { pending: [], turn: "" }, startedAt: "", lastAt: 900, msgs: 4, last: "好" },
      { id: "older-human", project: "erp", title: "上周重构登录页", askTitle: "上周重构登录页", providerId: "codex", status: "done", uncertain: false, runnerState: { pending: [], turn: "" }, startedAt: "", lastAt: 500, msgs: 6, last: "完成" },
      { id: "older-auto", project: "erp", title: "定时登录巡检", askTitle: "定时登录巡检", providerId: "codex", status: "done", uncertain: false, runnerState: { pending: [], turn: "" }, startedAt: "", lastAt: 400, msgs: 2, last: "正常", automated: true },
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

  test("6. 协作子任务完整父子层级：待批子任务仍挂在可见父事项下不拆平，已读父不吸走未读子，筛选只中子项时独立成行", () => {
    const cDone = { rootTaskId: "p-done-unread", total: 2, running: 0, needsAttention: 0, reported: 1 };
    const pDoneUnread = item("p-done-unread", "done", { seen: false, lastAt: 9000, collaboration: cDone });
    const subDoneUnread = item("c-done-unread", "done", { seen: false, lastAt: 8500, who: { roleName: "public Owner", project: "public" }, collaboration: cDone });

    const cRun = { rootTaskId: "p-run", total: 3, running: 1, needsAttention: 0, reported: 2 };
    const pRun = item("p-run", "running", { lastAt: 8000, collaboration: cRun });
    const subRunUnread = item("c-run-unread", "done", { seen: false, lastAt: 7500, collaboration: cRun });
    const subRunSeen = item("c-run-seen", "done", { seen: true, lastAt: 7000, collaboration: cRun });

    const cOrphan = { rootTaskId: "p-seen", total: 2, running: 0, needsAttention: 0, reported: 1 };
    const pSeen = item("p-seen", "done", { seen: true, lastAt: 5000, collaboration: cOrphan });
    const subStillUnread = item("c-still-unread", "done", { seen: false, lastAt: 5500, collaboration: cOrphan });

    const cHist = { rootTaskId: "p-hist", total: 2, running: 0, needsAttention: 0, reported: 1 };
    const pHist = item("p-hist", "done", { seen: true, lastAt: 4000, collaboration: cHist });
    const subHist = item("c-hist", "done", { seen: true, lastAt: 3500, collaboration: cHist });

    // 父子均 needs-you → 子任务仍保留在父事项下形成父子层级（70a3c89a）
    const cWait = { rootTaskId: "p-wait", total: 2, running: 0, needsAttention: 2, reported: 0 };
    const pWait = item("p-wait", "needs-you", { pending: 1, reason: "待批准", lastAt: 9500, collaboration: cWait });
    const subWait = item("c-wait", "needs-you", { pending: 1, reason: "待批准", lastAt: 9400, collaboration: cWait });

    const sections = v4WorkSections([
      pDoneUnread, subDoneUnread,
      pRun, subRunUnread, subRunSeen,
      pSeen, subStillUnread,
      pHist, subHist,
      pWait, subWait,
    ], [], [], "hand");

    const needs = sections.find((s) => s.key === "needs-you")!;
    expect(needs.items.map((x) => x.id)).toEqual(["p-wait"]);
    expect(needs.childrenByRoot?.["p-wait"]?.map((x) => x.id)).toEqual(["c-wait"]);

    const running = sections.find((s) => s.key === "running")!;
    expect(running.items.map((x) => x.id)).toEqual(["p-run"]);
    expect(running.childrenByRoot?.["p-run"]?.map((x) => x.id)).toEqual(["c-run-unread", "c-run-seen"]);
    expect(hasActiveSubtask(running.childrenByRoot!["p-run"]!)).toBe(true);

    const done = sections.find((s) => s.key === "done")!;
    expect(done.items.map((x) => x.id)).toEqual(["p-done-unread", "c-still-unread"]);
    expect(done.childrenByRoot?.["p-done-unread"]?.map((x) => x.id)).toEqual(["c-done-unread"]);
    expect(done.seen.map((x) => x.id)).toEqual(["p-seen", "p-hist"]);
    expect(done.childrenByRoot?.["p-seen"]).toBeUndefined();
    expect(done.childrenByRoot?.["p-hist"]?.map((x) => x.id)).toEqual(["c-hist"]);
    expect(hasActiveSubtask(done.childrenByRoot!["p-done-unread"]!)).toBe(true);
    expect(hasActiveSubtask(done.childrenByRoot!["p-hist"]!)).toBe(false);
    expect(hasActiveSubtask(done.childrenByRoot!["p-hist"]!, "c-hist")).toBe(true);

    // 角色筛选只命中子任务时，子任务保留为顶层独立行
    const filtered = v4WorkSections([pDoneUnread, subDoneUnread], [], [], "hand", "", "public Owner");
    expect(filtered.flatMap((s) => s.items).map((x) => x.id)).toEqual(["c-done-unread"]);
    expect(filtered[0]?.childrenByRoot).toBeUndefined();
  });

  test("7. 顶部置顶区去重与快照兜底、协作父子连带提升保留父子层级、全部 PR 移出工作区进入今日静默查看", () => {
    const pinNeed = item("pin-need", "needs-you", { pending: 1, reason: "待批准", lastAt: 9000 });
    const waitOld = item("wait-old", "needs-you", { pending: 1, reason: "待批准", lastAt: 4000 });
    const failNew = item("fail-new", "needs-you", { failed: true, reason: "失败", lastAt: 9500 });
    const prRed = item("pr:o/r#8", "done", { kind: "pr", aged: "pr", reason: "我的 PR：CI 没过", lastAt: 9800 });

    const collab = { rootTaskId: "p-del", total: 2, running: 0, needsAttention: 1, reported: 0, ownColumn: "done" as const, ownFailed: false, ownSeen: true };
    const pDel = item("p-del", "needs-you", { pending: 0, reason: "协作有 1 项需关注", seen: false, collaboration: collab, lastAt: 7000 });
    const cDel = item("c-del", "needs-you", { pending: 1, reason: "待批准", collaboration: collab, lastAt: 6000 });

    const pins = [
      { kind: "task" as const, ref: "pin-need", title: "置顶审批", pinnedAt: 200 },
      { kind: "task" as const, ref: "old-pin", title: "3天前置顶", project: "internal", pinnedAt: 100 },
    ];
    const all = [pinNeed, waitOld, failNew, prRed, pDel, cDel];
    const sections = v4WorkSections(all, [], [], "hand", "", "", pins);

    // PR 不再进入事项列表，改由 quietPrItems 供今日页静默展示
    expect(sections.map((s) => s.key)).toEqual(["pinned", "needs-you"]);
    expect(sections[0]?.items.map((x) => x.id)).toEqual(["pin-need", "old-pin"]);
    // waitOld(4000) → pDel(子任务 cDel=6000 挂在父行下) → failNew(9500)
    expect(sections[1]?.items.map((x) => x.id)).toEqual(["wait-old", "p-del", "fail-new"]);
    expect(sections[1]?.childrenByRoot?.["p-del"]?.map((x) => x.id)).toEqual(["c-del"]);
    expect(quietPrItems(all).map((x) => x.id)).toEqual(["pr:o/r#8"]);

    // 徽标排除 PR、不重复计仅连带提升的父任务 pDel：pinNeed + waitOld + failNew + cDel = 4
    expect(needsYouBadgeCount(all)).toBe(4);
    expect(canQuickDismiss(failNew)).toBe(true);
    expect(canQuickDismiss(prRed)).toBe(true);
    expect(canQuickDismiss(waitOld)).toBe(false);
  });

  test("8. 五态动作标、折叠态子任务待处理压过父运行态、待处理/未读正交筛选与归档判定（三端共享表）", () => {
    const running = item("run-1", "running", { lastAt: 9900 });
    const askDecide = item("as:q0", "needs-you", { kind: "ask", reason: "等你选角色", lastAt: 9850 });
    const askReply = item("as:q1", "needs-you", { kind: "ask", reason: "等你回答", lastAt: 9800 });
    const roomDeliver = item("room:rm-1", "needs-you", {
      reason: "可交付，等你放行",
      room: { id: "rm-1", stage: "done", status: "ready_to_deliver", activeSeat: null, participantCount: 2, autoHops: 2, maxAutoHops: 6 },
      lastAt: 9750,
    });
    const waitConfirm = item("w-1", "needs-you", { pending: 1, reason: "待批准", lastAt: 9700 });
    const failed = item("f-1", "done", { failed: true, aged: "failure", reason: "失败", lastAt: 9600 });
    const unreadCounted = item("u-1", "done", { seen: false, unreadCount: 3, lastAt: 9500 });
    const manual = item("u-2", "done", { seen: false, manualUnread: true, lastAt: 9400 });
    const readDone = item("r-1", "done", { seen: true, lastAt: 9300 });
    const autoUnread = item("a-1", "done", { seen: false, automated: true, lastAt: 9200 });

    expect(mobileRowSignal(running)).toEqual({ kind: "running" });
    expect(mobileRowSignal(askDecide)).toEqual({ kind: "action", actionTag: "decide" });
    expect(mobileRowSignal(askReply)).toEqual({ kind: "action", actionTag: "reply" });
    expect(mobileRowSignal(roomDeliver)).toEqual({ kind: "action", actionTag: "deliver" });
    expect(mobileRowSignal(waitConfirm)).toEqual({ kind: "action", actionTag: "confirm" });
    expect(mobileRowSignal(failed)).toEqual({ kind: "action", actionTag: "error" });
    expect(mobileRowSignal(unreadCounted)).toEqual({ kind: "unread", unreadCount: 3 });
    expect(mobileRowSignal(manual)).toEqual({ kind: "unread", manualUnread: true });
    expect(mobileRowSignal(readDone)).toEqual({ kind: "read" });

    // 折叠态：子任务待处理压过父任务运行中（70a3c89a）
    const aggDeliver = aggregateMobileSubtasksSignal([roomDeliver, waitConfirm]);
    expect(aggDeliver).toEqual({ kind: "action", actionCount: 2, actionTag: "deliver", unreadCount: 0, unreadItemCount: 0, runningCount: 0 });
    expect(effectiveMobileParentSignal({ kind: "running" }, aggDeliver, false)).toEqual({ kind: "action", actionTag: "deliver" });
    expect(effectiveMobileParentSignal({ kind: "running" }, aggDeliver, true)).toEqual({ kind: "running" });

    // 归档判定与目标 ID
    expect(canArchiveMobileItem(running)).toBe(false);
    expect(canArchiveMobileItem(waitConfirm)).toBe(false);
    expect(canArchiveMobileItem(roomDeliver)).toBe(false);
    expect(canArchiveMobileItem(failed)).toBe(true);
    expect(canArchiveMobileItem(readDone)).toBe(true);
    expect(mobileArchiveTargetId(askDecide)).toBe("as:q0");
    expect(mobileArchiveTargetId(roomDeliver)).toBe("room:rm-1");
    expect(mobileArchiveTargetId(item("t1#2", "done", { kind: "thread", links: { sessionId: "t1", threadIndex: 2 } }))).toBe("t1");

    expect(canAutoMarkSeen(unreadCounted)).toBe(true);
    expect(canAutoMarkSeen(manual)).toBe(true);
    expect(canAutoMarkSeen(waitConfirm)).toBe(false);
    expect(canAutoMarkSeen(failed)).toBe(false);
    expect(canMarkUnread(readDone)).toBe(true);
    expect(canMarkUnread(unreadCounted)).toBe(false);
    expect(canMarkUnread(failed)).toBe(false);

    // 置顶父任务（自身已读 ownSeen=true）+ 子任务（1 待确认 + 1 未读2条 + 1 已读）
    const pinCollab = { rootTaskId: "pin-root", total: 4, running: 0, needsAttention: 1, reported: 2, ownColumn: "done" as const, ownFailed: false, ownSeen: true };
    const pinRoot = item("pin-root", "needs-you", { pending: 0, seen: false, reason: "协作有 1 项需关注", collaboration: pinCollab, lastAt: 9100 });
    const pinChildWait = item("pin-c-wait", "needs-you", { pending: 1, reason: "待批准", collaboration: pinCollab, lastAt: 9050 });
    const pinChildUnread = item("pin-c-u", "done", { seen: false, unreadCount: 2, collaboration: pinCollab, lastAt: 9040 });
    const pinChildRead = item("pin-c-r", "done", { seen: true, collaboration: pinCollab, lastAt: 9030 });

    const pins = [
      { kind: "task" as const, ref: "pin-root", title: "置顶协作", pinnedAt: 500 },
      { kind: "task" as const, ref: "old-read-pin", title: "旧置顶", pinnedAt: 100 },
    ];
    const pool = [running, askDecide, askReply, roomDeliver, waitConfirm, failed, unreadCounted, manual, readDone, autoUnread, pinRoot, pinChildWait, pinChildUnread, pinChildRead];

    // 正交计数：待处理 N = askDecide + askReply + roomDeliver + waitConfirm + failed + pinChildWait = 6
    expect(countMobilePendingAttention(pool)).toBe(6);
    // 普通未读 M（hand）= unreadCounted + manual + pinChildUnread = 3（严格不含待处理与自动例行 a-1）
    expect(countMobilePlainUnread(pool, [], "hand")).toBe(3);
    expect(countMobilePlainUnread(pool, [], "all")).toBe(4);
    expect(countMobileUnreadAttention(pool, [], "hand")).toBe(9);
    expect(mobilePlainUnreadIds(pool, [], "hand")).toEqual(["u-1", "u-2", "pin-c-u"]);

    // pending 筛选：只含明确待处理（保留含待处理子任务的置顶父容器，不含普通未读）
    const pendingSections = v4WorkSections(pool, [], [], "hand", "", "", pins, undefined, "pending");
    expect(pendingSections.map((s) => s.key)).toEqual(["pinned", "needs-you", "done"]);
    expect(pendingSections[0]?.items.map((x) => x.id)).toEqual(["pin-root"]);
    expect(pendingSections[0]?.childrenByRoot?.["pin-root"]?.map((x) => x.id)).toEqual(["pin-c-wait"]);
    expect(pendingSections[1]?.items.map((x) => x.id)).toEqual(["w-1", "room:rm-1", "as:q1", "as:q0"]);
    expect(pendingSections[2]?.items.map((x) => x.id)).toEqual(["f-1"]);

    // unread 筛选：严格只含普通未读（不含待处理、不含失败、不含运行中）
    const unreadSections = v4WorkSections(pool, [], [], "hand", "", "", pins, undefined, "unread");
    expect(unreadSections.map((s) => s.key)).toEqual(["pinned", "done"]);
    expect(unreadSections[0]?.items.map((x) => x.id)).toEqual(["pin-root"]);
    expect(unreadSections[0]?.childrenByRoot?.["pin-root"]?.map((x) => x.id)).toEqual(["pin-c-u"]);
    expect(unreadSections[1]?.items.map((x) => x.id)).toEqual(["u-1", "u-2"]);
    expect(unreadSections[1]?.seen).toEqual([]);
  });
});
