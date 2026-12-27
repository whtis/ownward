// 只操作模拟接口，不派发、不执行预发布或生产命令。
import { beforeEach, expect, test } from "bun:test";
import { useDomHarness } from "../../test/dom-harness.ts";
import { paneKind } from "../new/route-kinds.ts";

const { h, mount, until, calls, routes, inputValue, click, btnByText, act } = useDomHarness({
  cleanupEach: true, width: 375, lang: "zh",
  routes: {
    "/api/providers/catalog": {
      claude: { models: ["auto", "default", "sonnet"] },
      codex: { models: [{ slug: "codex-a", efforts: ["high"] }] },
      agy: { models: ["gemini"] }, pi: { models: ["other"] },
      enabled: { agy: false },
    },
    "/api/work/items": { items: [], columns: {}, generatedAt: "t" },
  },
});
const project = { roleId: "owner", project: "internal", scope: "private", roleName: "Owner", dir: "/example", revision: 0 };
const base = { ...project, id: "wf-1", text: "导出 CSV", updatedAt: "2026-12-26T12:00:00Z", revision: 4, attempts: [] };
const posts = () => calls.filter((r) => r.method === "POST" && r.path === "/api/workflows").map((r) => r.body);
const button = (name: string) => document.querySelector<HTMLButtonElement>('[data-act="' + name + '"]')!;
const open = async (itemId = "new:workflow") => mount(h((await import("./RoomPane.tsx")).RoomPane, { itemId }));

beforeEach(async () => {
  (await import("../state.ts")).daemonState.value = { labs: { rooms: true } } as any;
  calls.length = 0;
});

test("实验室关闭时直达需求箱不请求数据", async () => {
  expect(paneKind("new:workflow")).toBe("room");
  (await import("../state.ts")).daemonState.value = { labs: { rooms: false } } as any;
  const root = await open();
  expect(root.querySelector('[data-lab-disabled="rooms"]')).not.toBeNull();
  expect(calls.some((c) => c.path === "/api/workflows")).toBe(false);
});

test("按项目保存七个显式型号，同一角色的节点可不同。只存不跑，编辑后提交带双版本，双击只发一次", async () => {
  const p = { ...project };
  const data = { ok: true, blocked: "", projects: [p], items: [] as any[] };
  routes["/api/workflows"] = ({ body }: any) => {
    if (body?.action === "configure") Object.assign(p, { revision: 1, models: body.models });
    if (body?.action === "draft") data.items = [{ ...base, ...body, revision: body.revision + 1, status: "draft" }];
    if (body?.action === "submit") Object.assign(data.items[0], { roomId: "room-a", status: "queued", step: "intake" });
    return data;
  };
  const root = await open();
  await until(() => root.querySelector('option[value="claude:sonnet"]'));
  const selects = [...root.querySelectorAll<HTMLSelectElement>("select[data-step]")];
  expect(selects).toHaveLength(7);
  expect([...selects[0].options].map((o) => o.value)).toEqual(["", "claude:sonnet", "codex:codex-a"]);
  await inputValue(root.querySelector("#wf-text"), base.text);
  await act(() => { button("wf-save").click(); button("wf-save").click(); });
  await until(() => button("wf-submit"));
  expect(posts().map((r) => r.action)).toEqual(["draft"]);
  expect(document.getElementById(button("wf-submit").getAttribute("aria-describedby")!)?.textContent)
    .toContain("仅提交可信需求。自测和预发布会以本机用户权限运行生成的代码与测试，生产上线另需确认。");
  expect(button("wf-submit").disabled).toBe(true);
  await inputValue(selects[0], "claude:sonnet", "change");
  await click(button("wf-copy"));
  await inputValue(selects[3], "codex:codex-a", "change");
  await click(button("wf-configure"));
  const [first, config] = posts();
  expect(config.roleId).toBe("owner");
  expect(config.revision).toBe(0);
  expect(Object.keys(config.models)).toEqual(["intake", "spec", "dev", "test", "qa", "assess", "release"]);
  expect(config.models.dev.model).toBe("sonnet");
  expect(config.models.test).toEqual({ provider: "codex", model: "codex-a", effort: "" });
  await click(button("wf-edit"));
  await inputValue(root.querySelector("#wf-text"), "导出 UTF-8 CSV");
  expect(button("wf-submit").disabled).toBe(true);
  await click(button("wf-save"));
  expect(posts().at(-1)).toEqual({ ...first, revision: 1, text: "导出 UTF-8 CSV" });
  await act(() => { button("wf-submit").click(); button("wf-submit").click(); });
  await until(() => button("wf-room"));
  expect(posts()).toHaveLength(4);
  expect(posts()[3]).toEqual({ action: "submit", revision: 2, id: first.id, projectRevision: 1 });
  expect(button("wf-submit")).toBeNull();
  await click(button("wf-room"));
  expect((await import("../router.ts")).route.value.item).toBe("room:room-a");
});

test("流程阻塞可以补充说明，结果未知不能重试，取消先确认", async () => {
  const item = { ...base, status: "blocked", reason: "需要样例", canRetry: true, roomId: "room-a" };
  routes["/api/workflows"] = ({ body }: any) => {
    if (body?.action === "retry") Object.assign(item, { status: "unknown", canRetry: false, revision: 5 });
    if (body?.action === "cancel") Object.assign(item, { status: "cancelled" });
    return { ok: true, projects: [project], items: [item] };
  };
  const root = await open();
  await until(() => button("wf-retry"));
  expect(root.textContent).toContain("需要样例");
  await inputValue(root.querySelector("article textarea"), "第一列写工号");
  await click(button("wf-retry"));
  expect(posts()[0]).toEqual({ action: "retry", id: base.id, revision: 4, note: "第一列写工号" });
  expect(button("wf-retry")).toBeNull();
  expect(root.textContent).toContain("执行结果不明");
  await click(btnByText(root, "取消流程"));
  expect(posts()).toHaveLength(1);
  await click(btnByText(root, "确定"));
  expect(posts()[1]).toEqual({ action: "cancel", id: base.id, revision: 5 });
});

test("模板和草稿被另一窗口更新时保留输入，不允许沿用新版本覆盖", async () => {
  const item = { ...base, status: "draft" };
  const p = { ...project };
  routes["/api/workflows"] = () => ({ ok: true, projects: [p], items: [item] });
  const root = await open();
  await until(() => button("wf-edit"));
  await click(button("wf-edit"));
  await inputValue(root.querySelector("#wf-text"), "尚未保存的内容");
  await inputValue(root.querySelector('select[data-step="intake"]'), "claude:sonnet", "change");
  await click(button("wf-copy"));
  expect(button("wf-configure").disabled).toBe(false);
  item.revision++;
  p.revision++;
  await click(btnByText(root, "刷新"));
  expect(root.querySelector<HTMLTextAreaElement>("#wf-text")?.value).toBe("尚未保存的内容");
  expect(button("wf-configure").disabled).toBe(true);
  expect(button("wf-save").disabled).toBe(true);
  expect(button("wf-submit").disabled).toBe(true);
  expect(posts()).toHaveLength(0);
});

test("同一房间保留人工请求坞、候选 SHA、各轮独立验收证据，移除通用写入口", async () => {
  routes["/api/rooms/room-a"] = {
    room: {
      id: "room-a", workflowId: base.id, title: base.text, project: "internal", stage: "deliver", status: "ready_to_deliver",
      participants: [{ seat: "dev", roleId: "owner", roleName: "Owner", taskId: "task-a" }], budget: {},
    },
    workflow: {
      ...base, status: "approval", step: "release", candidate: { sha: "a123456789", url: "https://preview.invalid/" },
      attempts: [
        { step: "qa", op: "qa", status: "failed", sha: "b123", summary: "首次导出失败" },
        { step: "qa", op: "qa", status: "passed", sha: "a123456789", summary: "复测通过", checks: [
          { id: "AC-1", status: "pass", title: "字符集", evidence: "编码 UTF-8" },
        ] },
        { step: "assess", op: "preview", status: "passed", sha: "a123456789", summary: "预发布 OK" },
      ],
    },
    decisions: [{
      id: "decision-a", requestId: "workflow-release:a:room-a", taskId: "task-a", kind: "signoff", state: "pending",
      subject: { toolName: "拍板", question: "确认上线 a123456789？", options: [{ label: "批准" }, { label: "退回" }] },
    }],
    timeline: [], blackboard: {}, capability: { isGit: true, hasStageShip: true },
  };
  const root = await open("room:room-a");
  await until(() => root.querySelector(".nx-rm-dock"));
  expect(root.querySelector(".nx-rm-dock")?.textContent).toContain("确认上线 a123456789");
  expect(root.querySelectorAll("li[data-step]")).toHaveLength(7);
  expect(root.querySelectorAll('li[data-step="qa"] details')).toHaveLength(2);
  expect(root.textContent).toContain("编码 UTF-8");
  expect(root.textContent).toContain("预发布验证");
  expect(root.querySelector('a[href="https://preview.invalid/"]')).not.toBeNull();
  expect(root.querySelector(".nx-rm-subbar,.nx-rm-composer,[data-act=toggle-settings],[data-act=room-ship]")).toBeNull();
  expect(button("open-workflow")).not.toBeNull();
});

test("工作流子任务即使项目支持预发布，也只允许打开原房间", async () => {
  routes["/api/dev/deliver"] = { ok: true, taskId: "task-a", workflowId: base.id, roomId: "room-a", capability: { isGit: true, hasStageShip: true } };
  const { ReportCard } = await import("../work/ReportCard.tsx");
  const task = { id: "task-a", kind: "task", branch: "feature", status: "exited", final: "完成", acts: [], nodes: [] };
  await mount(h(ReportCard, { item: task, data: { item: task }, model: null, sessionId: "task-a" } as any));
  await until(() => button("upgrade-room"));
  expect(button("upgrade-room").textContent).toContain("打开协作室");
  expect(button("deliver-ship")).toBeNull();
  expect(button("deliver-pr")).toBeNull();
});

test("自定义只读模板无需先配研发模型，节点可重排，提交绑定版本，完成不显示已上线", async () => {
  const p = { ...project, plans: [] as any[] };
  const data = { ok:true, blocked:"", projects:[p], items:[{ ...base, status:"draft", source:"lark" }] };
  routes["/api/workflows"] = ({body}:any) => {
    if (body?.action === "savePlan") p.plans = [{ id:body.id, name:body.name, revision:1, nodes:body.nodes }];
    if (body?.action === "submit") Object.assign(data.items[0], { plan:p.plans[0], status:"done", cursor:1 });
    return data;
  };
  const root = await open();
  await until(() => root.querySelector('option[value="claude:sonnet"]'));
  await click(button("wf-create-plan"));
  await inputValue(button("wf-plan-name"),"只读分析");
  expect(button("wf-save-plan").disabled).toBeTrue();
  await click(button("wf-add-node"));
  for (const [i, el] of [...root.querySelectorAll("[data-node]")].entries()) {
    await inputValue(el.querySelector("input"),i ? "准备" : "复核");
    await inputValue(el.querySelector("textarea"),"任务" + i);
    await inputValue(el.querySelector("select"),i ? "claude:sonnet" : "codex:codex-a","change");
  }
  await click(btnByText(root.querySelector('[data-node="1"]')!, "上移"));
  await click(button("wf-save-plan"));
  await until(() => !button("wf-submit").disabled);
  expect(root.textContent).toContain("来自飞书");
  expect(root.textContent).toContain("使用只读模板「只读分析」运行");
  await click(button("wf-submit"));
  const [save, submit] = posts();
  expect(save.nodes.map((n:any) => n.name)).toEqual(["准备","复核"]);
  expect(save.nodes[0].model.model).toBe("sonnet");
  expect(submit).toMatchObject({ action:"submit", planId:save.id, projectRevision:1 });
  expect(root.textContent).toContain("已完成");
  expect(root.textContent).not.toContain("已上线");
});
