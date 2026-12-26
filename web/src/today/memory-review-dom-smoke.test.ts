// 全部网络只在 happy-dom 夹具内，覆盖候选与提醒两个互斥操作入口。
import { expect, test } from "bun:test";
import { jsonRes, useDomHarness } from "../../test/dom-harness.ts";
import type { ActionView } from "../types.ts";

const { h, mount, render, act, btnByText, click, inputValue, calls, routes, until, unmount } = useDomHarness({
  url: "http://127.0.0.1:4517/?tab=today", lang: "zh", cleanupEach: true,
});
const api = "/api/today/memory-review";
const posts = () => calls.filter(c => c.method === "POST");
const action = (id: string, state = "open") => ({
  id, state, title: id, updatedAt: "2026-01-01", ref: { note: "work/memory/_candidates/2026-01-01.md" },
} as ActionView);
const work = action("memory:candidates");
const personal = action("memory:candidates:private");
const project = action("memory:project-candidates:20260101");
const role = action("memory:role-candidates:private:20260102");
const candidate = (id: string, scope = "work", kind = "global", suggested = "people") => ({
  id, scope, kind, suggested, text: "正文-" + id, type: "person", owner: "测试",
  evidence: "证据-" + id, source: scope + "/memory/_candidates/2026-01-01.md", date: "2026-01-01",
  targets: [
    { key: "people", label: "人物", path: scope + "/memory/people.md" },
    { key: "preferences", label: "偏好", path: scope + "/memory/preferences.md" },
  ],
});
async function show(actions: ActionView[], items: unknown[]) {
  calls.length = 0;
  routes["GET " + api] = () => ({ ok: true, items, warnings: [] });
  routes["GET /api/actions"] = [];
  routes["POST " + api] = { ok: false, msg: "未写入" };
  const { MemoryReview } = await import("./MemoryReview.tsx");
  const root = await mount(h(MemoryReview, { actions }));
  await until(() => btnByText(root, "展开审核"));
  expect(root.textContent).not.toContain("正文-");
  await click(btnByText(root, "展开审核"));
  return root;
}

test("只审核开放范围，切换分类与稍后不写入。取消或更换目标都必须重新确认", async () => {
  const items = [candidate("one", ""), candidate("two", "private"), candidate("three", "private", "role", ""),
    candidate("hidden", "work", "project"), candidate("hidden2", "work", "role")];
  const root = await show([work, personal, role, action(project.id, "snoozed"), action("memory:role-candidates:123", "resolved")], items);
  expect(root.textContent).toContain("记忆候选待审核（3 条）");
  expect(root.textContent).not.toContain("hidden");
  expect(root.textContent).toContain("正文-one");
  expect(root.textContent).not.toContain("正文-two");
  await click(btnByText(root, "个人 2"));
  expect(root.textContent).toContain("正文-two");
  await click(btnByText(root, "角色 1"));
  expect(btnByText(root, "编辑后采纳")).toBeUndefined();
  expect(btnByText(root, "采纳")?.disabled).toBeTrue();
  await inputValue(root.querySelector("select"), "people", "change");
  await click(btnByText(root, "采纳"));
  expect(root.querySelector(".nx-confirm")?.textContent).toContain("private/memory/people.md");
  await inputValue(root.querySelector("select"), "preferences", "change");
  expect(btnByText(root, "确认写入")).toBeUndefined();
  await click(btnByText(root, "丢弃"));
  await click(btnByText(root, "取消"));
  await click(btnByText(root, "稍后处理"));
  expect(root.textContent).not.toContain("正文-three");
  await click(btnByText(root, "显示稍后处理的 1 条"));
  expect(root.textContent).toContain("正文-three");
  expect(posts()).toEqual([]);
});

test("编辑全局候选只提交指定 ID、正文与目标，留下其余候选。最后一条回执跨卸载保留，可直达正式笔记", async () => {
  const { MemoryReceipt } = await import("./MemoryReview.tsx");
  const items = [candidate("a"), candidate("b")];
  const root = await show([work], items);
  const receipt = await mount(h(MemoryReceipt, {}));
  routes["POST " + api] = () => {
    const { id } = items.shift()!;
    return { ok: true, results: [{ id, ok: true, path: "work/memory/preferences.md", msg: "已写入" }] };
  };
  expect(root.textContent).toContain("证据-a");
  await click(btnByText(root, "编辑后采纳"));
  const field = root.querySelector("textarea");
  await inputValue(field, "𠀀".repeat(1001));
  expect(btnByText(root, "采纳")?.disabled).toBeTrue();
  await inputValue(field, " 修改后 ");
  await inputValue(root.querySelector("select"), "preferences", "change");
  await click(btnByText(root, "采纳"));
  expect(posts()).toEqual([]);
  await click(btnByText(root, "确认写入"));
  expect(posts().map(c => c.body)).toEqual([{ op: "accept", items: [{ id: "a", target: "preferences", text: "修改后" }] }]);
  expect(root.textContent).not.toContain("正文-a");
  expect(root.textContent).toContain("正文-b");
  expect(root.textContent).toContain("剩余 1 条");
  expect(root.textContent).toContain("查看正式笔记 · work/memory/preferences.md");
  expect(receipt.textContent).toBe("");
  await inputValue(root.querySelector("select"), "preferences", "change");
  await click(btnByText(root, "采纳"));
  await click(btnByText(root, "确认写入"));
  unmount(root);
  expect(receipt.textContent).toContain("已采纳 1 条");
  await click(btnByText(receipt, "查看正式笔记 · work/memory/preferences.md"));
  expect((await import("../router.ts")).route.value.path).toBe("work/memory/preferences.md");
  await click(btnByText(receipt, "知道了"));
  expect(receipt.textContent).toBe("");
  expect(calls.some(c => c.path === "/api/actions")).toBeTrue();
});

test("批选限当前页与类别，部分成功只移除成功项。丢弃不提交目标或编辑文本", async () => {
  const items = ["a", "b", "c", "d", "e", "f"].map(id => candidate(id));
  items.push(candidate("g", "work", "project"));
  const root = await show([work, project], items);
  await click(root.querySelector('input[type="checkbox"]'));
  await click(btnByText(root, "采纳所选（5）"));
  expect(posts()).toEqual([]);
  await click(btnByText(root, "下一页"));
  expect(btnByText(root, "确认写入")).toBeUndefined();
  await click(btnByText(root, "上一页"));
  expect(btnByText(root, "采纳所选（5）")).toBeUndefined();
  await click(root.querySelector('input[type="checkbox"]'));
  await click(btnByText(root, "采纳所选（5）"));
  routes["POST " + api] = () => {
    const results = items.splice(0, 4).map(({ id }) => ({ id, ok: true, msg: "已写入", path: "work/memory/people.md" }));
    return { ok: false, results: [...results, { id: "e", ok: false, msg: "疑似冲突" }] };
  };
  await click(btnByText(root, "确认写入"));
  expect(posts()[0].body).toEqual({ op: "accept", items: ["a", "b", "c", "d", "e"].map(id => ({ id, target: "people" })) });
  expect(root.textContent).toContain("已采纳 4 条");
  expect(root.textContent).toContain("疑似冲突");
  expect(root.textContent).toContain("正文-e");
  expect(root.textContent).not.toContain("正文-d");
  routes["POST " + api] = jsonRes({ ok: false, msg: "请求被拒绝" }, 403);
  await click(btnByText(root, "编辑后采纳"));
  await click(btnByText(root, "丢弃"));
  await click(btnByText(root, "确认丢弃"));
  expect(posts()[1].body).toEqual({ op: "dismiss", items: [{ id: "e" }] });
  expect(root.textContent).toContain("请求被拒绝");
  expect(root.querySelector("textarea")?.value).toBe("正文-e");
});

test("同范围多选可统一指定位置，改选撤销确认，逐条保留不同路径与编辑。重复项不算新写入", async () => {
  const items = ["note", "fact", "pitfall", "operations", "person", "extra"].map(type =>
    ({ ...candidate(type, "work", "global", ""), type }));
  items[1].targets[1].path = "work/projects/sample/preferences.md";
  items.push(candidate("other", "private", "global", ""), candidate("project", "work", "project", ""));
  const root = await show([work, personal, project], items);
  for (const name of ["笔记", "事实", "已知陷阱", "部署与排障"]) expect(root.textContent).toContain(name);
  await click(btnByText(root, "编辑后采纳"));
  await inputValue(root.querySelector("textarea"), "保留编辑");
  const picks = root.querySelectorAll('.nx-mem-item input[type="checkbox"]');
  await click(picks[0]);
  await click(picks[1]);
  expect(btnByText(root, "采纳所选（2）")?.disabled).toBeTrue();
  const batch = root.querySelector(".nx-mem-panel > .nx-mem-line select");
  await inputValue(batch, "people", "change");
  await click(btnByText(root, "采纳所选（2）"));
  await inputValue(batch, "preferences", "change");
  expect(btnByText(root, "确认写入")).toBeUndefined();
  await click(btnByText(root, "采纳所选（2）"));
  const paths = [...root.querySelectorAll(".nx-confirm .nx-mem-path")].map(el => el.textContent);
  expect(paths).toEqual(["work/memory/preferences.md", "work/projects/sample/preferences.md"]);
  expect(posts()).toEqual([]);
  routes["POST " + api] = () => ({
    ok: true, results: items.splice(0, 2).map((item, i) => ({ id: item.id, ok: true, msg: "完成", path: paths[i], duplicate: i === 1 })),
  });
  await click(btnByText(root, "确认写入"));
  expect(posts()[0].body).toEqual({ op: "accept", items: [
    { id: "note", target: "preferences", text: "保留编辑" },
    { id: "fact", target: "preferences" },
  ] });
  expect(root.textContent).toContain("已采纳 1 条");
  expect(root.textContent).toContain("已清理 1 条重复候选，未重复写入");
  expect(btnByText(root, "采纳")?.disabled).toBeTrue();
  expect(root.textContent).not.toContain("批量指定位置");
});

test("无法解析的候选只给开放范围提供来源，推迟与关闭范围不会泄露文件名", async () => {
  const { MemoryReview } = await import("./MemoryReview.tsx");
  routes["GET " + api] = { ok: true, items: [], warnings: [
    "work/memory/_candidates/2026-02-03.md 含未识别内容",
    "private/memory/_candidates/2026-02-04.md 无法安全解析",
    "work/roles/hidden/_candidates/123.md 无法安全解析",
  ] };
  const root = await mount(h(MemoryReview, { actions: [work, action(personal.id, "snoozed")] }));
  await until(() => btnByText(root, "重试"));
  expect(root.textContent).toContain("work/memory/_candidates/2026-02-03.md");
  expect(root.textContent).not.toContain("private");
  expect(root.textContent).not.toContain("hidden");
});

test("读取失败时仅提供来源和重试。关闭与推迟只请求状态接口，已推迟范围不参与", async () => {
  calls.length = 0;
  routes["GET " + api] = jsonRes({ ok: false }, 500);
  const { MemoryReview } = await import("./MemoryReview.tsx");
  const actions = [work, project, action(personal.id, "snoozed")];
  const root = await mount(h(MemoryReview, { actions }));
  await until(() => btnByText(root, "重试"));
  expect(root.textContent).toContain("查看来源");
  expect(root.textContent).not.toContain(personal.id);
  expect(btnByText(root, "展开审核")).toBeUndefined();
  routes["GET " + api] = { ok: true, items: [candidate("only")], warnings: [] };
  await click(btnByText(root, "重试"));
  expect(root.textContent).toContain("记忆候选待审核（1 条）");
  await click(btnByText(root, "仅关闭提醒"));
  expect(posts()).toEqual([]);
  await click(btnByText(root, "确定"));
  expect(posts()[0].body).toMatchObject({ ids: [work.id, project.id], state: "resolved" });
  await click(btnByText(root, "全部推迟到明天"));
  expect(posts()[1].body).toMatchObject({ ids: [work.id, project.id], state: "snoozed" });
  expect(posts()[1].body.snoozeMin).toBeGreaterThan(0);
  expect(posts().map(c => c.path)).toEqual(["/api/actions/state", "/api/actions/state"]);
  await act(() => render(h(MemoryReview, { actions: [action(work.id, "resolved")] }), root));
  expect(root.textContent).toBe("");
});

test("个人目标跨周必须先提示归档旧周，确认后附带原目标版本", async () => {
  const item = { ...candidate("next", "private", "global", "goals"), type: "goal", targets: [{
    key: "goals", label: "本周目标", path: "private/memory/goals.md", rollover: { from: "2026-W51", to: "2026-W52", version: "week-hash" },
  }] };
  const root = await show([personal], [item]);
  await click(btnByText(root, "采纳"));
  expect(root.querySelector(".nx-confirm")?.textContent).toContain("2026-W51 的原目标会完整移到历史区");
  expect(posts()).toHaveLength(0);
  await click(btnByText(root, "确认写入"));
  expect(posts()[0]?.body).toMatchObject({ items: [{ id: "next", target: "goals", rollover: "week-hash" }] });
});

test("每日处理简报、处理记录查看与一键撤销（含 0 待确认静默简报卡）", async () => {
  const { MemoryReview, MemoryBriefingCard } = await import("./MemoryReview.tsx");
  const briefing = {
    windowDays: 14,
    todayDate: "2026-12-23",
    today: { total: 3, archived: 1, committed: 1, merged: 0, discarded: 1, needsConfirm: 1, undone: 0 },
    recent: { total: 3, archived: 1, committed: 1, merged: 0, discarded: 1, needsConfirm: 1, undone: 0 },
  };
  const records = [
    {
      id: "20261223-abc123", scope: "work", date: "2026-12-23", at: "2026-12-23T01:00:00Z",
      action: "auto_archived", reason: "有原文证据的客观事实，自动归档", kind: "global", owner: "工作",
      type: "fact", text: "客观事实条目", evidence: "原文证据 A", targetPath: "work/memory/facts.md", undoable: true,
    },
    {
      id: "20261223-def456", scope: "private", date: "2026-12-23", at: "2026-12-23T01:05:00Z",
      action: "auto_discarded", reason: "临时沟通或低价值候选，自动丢弃", kind: "global", owner: "个人",
      type: "low_value", text: "临时寒暄条目", evidence: "原文证据 B", undoable: true,
    },
  ];
  calls.length = 0;
  routes["GET " + api] = () => ({
    ok: true,
    items: [{ ...candidate("p1", "work", "global", "preferences"), type: "preference", triageCategory: "长期偏好", triageReason: "长期偏好，留待人工确认" }],
    warnings: [],
    briefing,
    records,
  });
  routes["POST /api/today/memory-triage/undo"] = () => {
    records[0].undoneAt = "2026-12-23T02:00:00Z";
    records[0].undoable = false;
    return { ok: true, msg: "已从 work/memory/facts.md 撤回自动写入", restored: false };
  };
  routes["GET /api/actions"] = [];

  const root = await mount(h(MemoryReview, { actions: [work] }));
  await until(() => btnByText(root, "查看处理记录（2）"));
  expect(root.textContent).toContain("今日已自动处理：自动归档 1 条 · 入承诺 1 条 · 忽略 1 条");
  await click(btnByText(root, "查看处理记录（2）"));
  expect(root.textContent).toContain("客观事实条目");
  expect(root.textContent).toContain("临时寒暄条目");
  await click(btnByText(root, "撤销"));
  expect(posts()).toHaveLength(0);
  await click(btnByText(root, "确认撤销"));
  expect(posts()[0]?.path).toBe("/api/today/memory-triage/undo");
  expect(posts()[0]?.body).toEqual({ scope: "work", id: "20261223-abc123", restoreToPending: false });
  expect(root.textContent).toContain("已撤销");
  unmount(root);

  // 0 待确认时 MemoryBriefingCard 安静展示简报并支持恢复被忽略的候选
  calls.length = 0;
  routes["GET /api/today/memory-triage"] = () => ({ ok: true, briefing, records });
  const quietRoot = await mount(h(MemoryBriefingCard, {}));
  await until(() => btnByText(quietRoot, "查看处理记录（2）"));
  expect(quietRoot.textContent).toContain("记忆自动处理简报");
  expect(quietRoot.textContent).toContain("暂无需要确认的条目");
  await click(btnByText(quietRoot, "查看处理记录（2）"));
  await click(btnByText(quietRoot, "恢复待确认"));
  await click(btnByText(quietRoot, "确认恢复"));
  expect(posts()[0]?.body).toEqual({ scope: "private", id: "20261223-def456", restoreToPending: true });
});
