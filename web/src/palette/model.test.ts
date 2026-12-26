import { expect, test } from "bun:test";
import type { WorkItem } from "../types.ts";
import { filterLocal, highlight, localItems, results, moveSel, noteItems, sessionItems, shareItems } from "./model.ts";

const W = (id: string, title: string): WorkItem => ({ id, kind: "task", title, who: { roleName: "ERP Owner", project: "erp" }, column: "running", reason: "在跑", pending: 0, nodes: [], conclusion: "", lastAt: 0, links: { sessionId: id }, seen: false, fresh: false, acts: [] });
const items = localItems({ sections: [{ id: "ui", label: "界面", desc: "皮肤与语言" }], work: [W("t1", "导出按钮挪到右上角"), W("t2", "修复登录")] });

test("本地项：页面 + 设置分节 + 动作 + 一件事，各自跳到现有路由", () => {
  expect(items.find((x) => x.key === "page:chat")?.target).toEqual({ route: { tab: "work", item: "assistant" } });
  expect(items.find((x) => x.key === "page:board")?.target).toEqual({ route: { tab: "today", todayView: "board", item: null } });
  expect(items.find((x) => x.key === "page:today")?.target).toEqual({ route: { tab: "today", item: null, todayView: null } });
  expect(items.find((x) => x.key === "page:roles")?.target).toEqual({ route: { tab: "roles", item: null } });
  expect(items.find((x) => x.key === "page:calendar")?.target).toEqual({ route: { tab: "today", item: null, todayView: "calendar" } });
  expect(items.find((x) => x.key === "page:notes")?.target).toEqual({ route: { tab: "notes", item: null, libraryTab: null, shareId: null } });
  expect(items.find((x) => x.key === "page:shares")?.target).toEqual({ route: { tab: "notes", libraryTab: "shares", shareId: null, item: null } });
  expect(items.find((x) => x.key === "set:ui")?.target).toEqual({ route: { tab: "settings", item: "ui" } });
  expect(items.find((x) => x.key === "item:t1")?.target).toEqual({ route: { tab: "work", item: "t1" } });
  expect(items.find((x) => x.key === "act:triage")?.target).toEqual({ action: "triage" });
});

test("筛选：子串不分大小写，命中提示也算；输入「设置」筛出页面项", () => {
  expect(filterLocal(items, "导出").map((x) => x.key)).toEqual(["item:t1"]);
  expect(filterLocal(items, "erp").map((x) => x.key)).toEqual(["item:t1", "item:t2"]);
  expect(filterLocal(items, "设置").map((x) => x.group)).toEqual(["page", "page"]);
});

test("同一会话保留多条消息，按来源和时间筛选，事项同时间按标识稳定排列", () => {
  const now = Date.UTC(2026, 11, 18), yesterday = now - 86400000;
  const hit = { field: "message" as const, taskId: "t1", title: "校对", project: "erp", roleName: "编辑", archived: false, at: now };
  const remote = sessionItems([
    { ...hit, ord: 9, snippet: "简历新稿" },
    { ...hit, taskId: "as:old", messageId: "reply", snippet: "简历二稿", at: yesterday },
    { ...hit, ord: 0, snippet: "简历初稿", at: now - 15 * 86400000 },
  ]);
  const local = localItems({ sections: [], work: [{ ...W("b", "简历"), lastAt: now }, { ...W("a", "简历"), lastAt: now }, W("c", "简历")] });
  expect(results(local, remote, "简历", "messages", "all", 0, now).map((x) => x.key)).toEqual(["msg:t1:9", "msg:as:old:reply", "msg:t1:0"]);
  expect(results(local, remote, "简历", "all", "task", 7, now).map((x) => x.key)).toEqual(["msg:t1:9", "item:a", "item:b"]);
  expect(results(local, remote, "简历", "messages", "assistant", 30, now)[0]?.hit?.messageId).toBe("reply");
  expect(results(local, [], "ERP", "items", "all", 0, now)[0]?.hit?.field).toBe("role");
  expect(results(local, [], "简历", "items", "all", 0, now)[0]?.hit?.field).toBe("title");
});

test("笔记和分享保留原入口", () => {
  expect(noteItems([{ path: "/v/notes/a.md", name: "a.md", dir: "notes" }])[0]).toMatchObject({ group: "note", label: "a.md", target: { route: { tab: "notes", path: "notes/a.md", item: null } } });
  expect(noteItems([{ path: "/v/work/memory/goals.md", name: "goals", dir: "work/memory" }], "/v")[0]).toMatchObject({ group: "note", label: "goals", target: { route: { tab: "notes", path: "work/memory/goals.md", item: null } } });
  expect(noteItems([{ path: "/v/README.md", name: "README", dir: "" }])[0]).toMatchObject({ group: "note", label: "README", target: { route: { tab: "notes", path: "README.md", item: null } } });
  expect(shareItems([{ token: "AbCdEfGhIjKlMnOpQrStUv", title: "竞品分析", visibilityLabel: "凭码", source: { roleName: "Owner" } }])[0]).toMatchObject({
    group: "share",
    label: "竞品分析",
    hint: "凭码 · Owner",
    target: { route: { tab: "notes", libraryTab: "shares", shareId: "AbCdEfGhIjKlMnOpQrStUv", item: null } },
  });
});

test("设置项：空查询不列；输「巡检」从标签、提示或 terms 命中，排在设置分节后面、一件事前面", () => {
  const settings = [
    { key: "field:/watchdog/enabled", group: "setting" as const, label: "启用卡住巡检", hint: "派发 · 卡住巡检", terms: "卡住巡检 超时检查", ptr: "/watchdog/enabled", target: { route: { tab: "settings" as const, item: "dispatch", field: "/watchdog/enabled" } } },
    { key: "field:/heartbeat/enabled", group: "setting" as const, label: "启用心跳", hint: "主助手", terms: "", ptr: "/heartbeat/enabled", target: { route: { tab: "settings" as const, item: "assistant", field: "/heartbeat/enabled" } } },
  ];
  const all = localItems({ sections: [{ id: "dispatch", label: "派发", desc: "卡住巡检、Worktree" }], work: [W("t3", "巡检一下登录")], verticals: [], settings });
  expect(filterLocal(all, "").some((x) => x.group === "setting")).toBe(false);
  expect(filterLocal(all, "巡检").map((x) => x.key)).toEqual(["set:dispatch", "item:t3", "field:/watchdog/enabled"]);
  // pointer 只在输入以 / 开头时参与匹配；不到 2 个字不列设置项
  expect(filterLocal(all, "watchdog").some((x) => x.group === "setting")).toBe(false);
  expect(filterLocal(all, "/watchdog/en")[0]?.target).toEqual({ route: { tab: "settings", item: "dispatch", field: "/watchdog/enabled" } });
  expect(filterLocal(all, "巡").some((x) => x.group === "setting")).toBe(false);
});

test("设置项不挤掉一件事（评审 M1）：30 件带「派发」的事 + 一大片「派发」设置项，事全在前，设置项最多 5 条排最后", () => {
  const work = Array.from({ length: 30 }, (_, i) => W(`w${i}`, `派发任务 ${i}`));
  const settings = Array.from({ length: 12 }, (_, i) => ({ key: `field:/dispatch/x${i}`, group: "setting" as const, label: `派发默认项 ${i}`, hint: "派发", terms: "", ptr: `/dispatch/x${i}`, target: { route: { tab: "settings" as const, item: "dispatch", field: `/dispatch/x${i}` } } }));
  const got = filterLocal(localItems({ sections: [{ id: "dispatch", label: "派发", desc: "派发默认值" }], work, verticals: [], settings }), "派发");
  expect(got.length).toBe(20);
  const groups = got.map((x) => x.group);
  expect(groups.filter((g) => g === "item").length).toBe(14);
  expect(groups.filter((g) => g === "setting").length).toBe(5);
  expect(groups.lastIndexOf("item")).toBeLessThan(groups.indexOf("setting"));
  expect(got[1]?.key).toBe("item:w0");
});

test("高亮：不分大小写、保留原文大小写、多处命中、空查询原样", () => {
  expect(highlight("Fix CI and ci", "ci")).toEqual([["Fix ", false], ["CI", true], [" and ", false], ["ci", true]]);
  expect(highlight("abc", "")).toEqual([["abc", false]]);
  expect(highlight("abc", "zz")).toEqual([["abc", false]]);
});

test("↑↓ 到头停住", () => {
  expect(moveSel(0, -1, 5)).toBe(0); expect(moveSel(4, 1, 5)).toBe(4); expect(moveSel(1, 1, 5)).toBe(2); expect(moveSel(3, 1, 0)).toBe(0);
});
