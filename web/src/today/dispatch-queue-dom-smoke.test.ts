import { expect, test } from "bun:test";
import { jsonRes, useDomHarness } from "../../test/dom-harness.ts";

const path = "/api/today/dispatch-queue";
const { h, mount, until, click, inputValue, btnByText, calls, setFetch } = useDomHarness({});

test("批量入队回包丢失不丢草稿，重试使用同一凭据，开始、暂停、撤回分别提交", async () => {
  const { DispatchQueue } = await import("./DispatchQueue.tsx");
  const q = { ok: true, paused: true, revision: 0, limit: 2, items: [] as any[] };
  let lost = true;
  setFetch((r) => {
    if (r.path === "/api/roles") return jsonRes({ roles: [{ id: "test", name: "测试", status: "active", dirs: ["/src", "/test"] }] });
    if (r.path !== path) return jsonRes({});
    if (r.method === "GET") return jsonRes(q);
    const b = r.body;
    if (b.action === "add" && !q.items.length) {
      q.items = b.prompts.map((prompt: string, i: number) => ({ id: String(i), prompt, state: "queued", dir: b.dir }));
      if (lost) { lost = false; q.revision++; throw new Error("网络中断"); }
    }
    if (b.action === "pause" || b.action === "resume") q.paused = b.action === "pause";
    if (b.action === "limit") q.limit = b.limit;
    if (b.action === "cancel") q.items = q.items.filter((x) => x.id !== b.id);
    q.revision++;
    return jsonRes(q);
  });
  const root = await mount(h(DispatchQueue, { openTask: () => {} }));
  const el = (sel: string) => root.querySelector(sel), btn = (name: string) => btnByText(root, name);
  const posted = () => calls.filter((c) => c.path === path && c.method === "POST").map((c) => c.body);
  await click(el("[aria-expanded]"));
  await until(() => el('option[value="test"]'));
  expect(btn("开始派发")?.disabled).toBe(true);
  await inputValue(el('[aria-label="指派角色"]'), "test");
  await inputValue(el('[aria-label="工作目录"]'), "/test");
  await inputValue(el("textarea"), " A\n\nB ");
  expect(posted()).toEqual([]);
  await click(btn("加入队列（2）"));
  expect((el("textarea") as HTMLTextAreaElement).value).toContain("A");
  expect(posted()[0]).toMatchObject({ action: "add", prompts: ["A", "B"], roleId: "test", dir: "/test", revision: 0 });
  expect(posted()[0].clientMutationId).toBeTruthy();
  await click(btn("加入队列（2）"));
  expect(posted()[1].clientMutationId).toBe(posted()[0].clientMutationId);
  expect((el("textarea") as HTMLTextAreaElement).value).toBe("");
  await inputValue(el(".nx-dq-controls select"), "1");
  await click(btn("开始派发"));
  await click(btn("撤回"));
  await click(btn("暂停派发"));
  expect(posted().slice(2)).toEqual([
    { action: "limit", limit: 1, revision: 2 }, { action: "resume", revision: 3 },
    { action: "cancel", id: "0", revision: 4 }, { action: "pause", revision: 5 },
  ]);
  expect(root.querySelectorAll(".nx-dq-row").length).toBe(1);
});

test("不带角色时可以保留多行，打开待答复的原任务不会代为处理", async () => {
  const { DispatchQueue } = await import("./DispatchQueue.tsx");
  const row = { id: "a", taskId: "abc", prompt: "A", state: "running", dir: "/test", waiting: true };
  const q = { ok: true, paused: false, revision: 4, limit: 2, items: [row] };
  setFetch((r) => jsonRes(r.path === path ? q : { roles: [] }));
  let opened = "";
  const root = await mount(h(DispatchQueue, { openTask: (_: HTMLButtonElement, id: string) => { opened = id; } }));
  const start = calls.length;
  await click(root.querySelector("[aria-expanded]"));
  expect(root.textContent).toContain("需要你");
  await click(btnByText(root, "打开会话"));
  expect(opened).toBe("abc");
  await inputValue(root.querySelector('[aria-label="工作目录"]'), "/test");
  await inputValue(root.querySelector("textarea"), "标题\n细节");
  await click(root.querySelector('input[type="checkbox"]'));
  await click(btnByText(root, "加入并自动派发（1）"));
  const writes = calls.slice(start).filter((c) => c.method !== "GET");
  expect(writes).toHaveLength(1);
  expect(writes[0].body).toMatchObject({ action: "add", prompts: ["标题\n细节"], dir: "/test", roleId: "" });
});
