// 独立 happy-dom 进程：确认是专用 POST、范围不暗选、状态转换和失败仍留在卡上。
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import type { AssistantRoleProposal, AssistantState } from "../types.ts";

const win = new Window({ url: "http://127.0.0.1:4517/?tab=work&item=assistant" });
const g = globalThis as any;
const KEYS = ["window", "document", "navigator", "location", "history", "localStorage", "sessionStorage", "HTMLElement", "HTMLTextAreaElement", "HTMLInputElement", "HTMLSelectElement", "HTMLDialogElement",
  "Element", "Node", "Text", "Event", "KeyboardEvent", "MouseEvent", "CustomEvent", "matchMedia", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame", "addEventListener", "removeEventListener", "dispatchEvent", "DocumentFragment", "SVGElement"];
const saved: Record<string, unknown> = {};
let h: any, render: any, act: any, Card: any, View: any, root: HTMLDivElement;
let store: typeof import("./store.ts");
let CUR: AssistantState;
let postReply: (body: any) => Promise<Response>;
let assistantReply: (() => Promise<Response>) | undefined;
const posts: { url: string; body: any }[] = [], gets: string[] = [], opened: string[] = [];
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const tick = () => new Promise((r) => setTimeout(r, 0));
const proposal = (overrides: Partial<AssistantRoleProposal> = {}): AssistantRoleProposal => ({
  id: "proposal-1", kind: "domain", name: "素材整理", description: "整理每周发布素材", scopes: ["work", "private"], dispatch: true, status: "pending", ...overrides,
});
const state = (p: AssistantRoleProposal): AssistantState => ({ messages: [
  { id: "u1", role: "user", text: "整理素材", ts: "2026-11-26T09:00:00Z" },
  { id: "a1", role: "assistant", text: "原生客户端文字兜底", ts: "2026-11-26T09:00:01Z", replyTo: "u1", roleProposal: p },
] });
function Host() { return h(Card, { proposal: store.assistant.value!.messages[1].roleProposal, go: (id: string) => opened.push(id) }); }
const button = (action: string) => root.querySelector<HTMLButtonElement>(`[data-act="${action}"]`)!;
const field = (name: string) => root.querySelector<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>(`[name="${name}"]`)!;
async function mount(p: AssistantRoleProposal, view = false) {
  CUR = state(p);
  await act(() => { store.assistant.value = CUR; render(h(view ? View : Host, { itemId: "assistant" }), root); });
  for (let i = 0; i < 50 && !root.querySelector(".nx-as-proposal"); i++) await act(tick);
}
async function input(name: string, value: string) {
  await act(() => { const el = field(name); el.value = value; el.dispatchEvent(new Event(name === "scope" ? "change" : "input", { bubbles: true })); });
}
async function click(action: string) { await act(async () => { button(action).click(); await tick(); }); }

beforeAll(async () => {
  for (const k of KEYS) { saved[k] = g[k]; const v = (win as any)[k]; g[k] = typeof v === "function" && /^[a-z]/.test(k) ? v.bind(win) : v; }
  win.localStorage.setItem("ownward-lang", "zh");
  saved.fetch = g.fetch;
  g.fetch = async (url: string, init?: RequestInit) => {
    const path = String(url).split("?")[0];
    if (init?.method === "POST") {
      const body = JSON.parse(String(init.body || "{}")); posts.push({ url: path, body });
      if (path === "/api/assistant/role-proposal") return postReply(body);
      throw new Error(`Unexpected model/send request: ${path}`);
    }
    gets.push(path);
    if (path === "/api/assistant") return assistantReply ? assistantReply() : json(CUR);
    if (path === "/api/work/items") return json({ items: [], columns: {}, generatedAt: "" });
    return json({ ok: true });
  };
  ({ h, render } = await import("preact"));
  ({ act } = await import("preact/test-utils"));
  store = await import("./store.ts");
  ({ RoleProposalCard: Card } = await import("./RoleProposalCard.tsx"));
  ({ AssistantView: View } = await import("./AssistantView.tsx"));
  (await import("../router.ts")).resetRouteForTests();
});
beforeEach(() => {
  root = document.createElement("div"); document.body.appendChild(root);
  posts.length = 0; gets.length = 0; opened.length = 0; assistantReply = undefined;
  postReply = async () => json({ ok: false, msg: "未配置测试结果" });
});
afterEach(() => { render(null, root); root.remove(); });
afterAll(() => { for (const k of Object.keys(saved)) g[k] = saved[k]; win.close(); });

test("message card replaces fallback, requires explicit scope, posts edits once and refreshes shared state", async () => {
  await mount(proposal(), true);
  expect(root.querySelector(".nx-cv-body > .nx-as-proposal")).not.toBeNull();
  expect(root.textContent).not.toContain("原生客户端文字兜底");
  expect(root.querySelector('.nx-as-block[data-state="ask"]')).not.toBeNull();
  expect(field("scope").value).toBe("__choose__");
  expect(button("create-and-dispatch").disabled).toBe(true);
  expect(button("once").disabled).toBe(true);
  await input("scope", "private");
  await input("name", "  发布素材  ");
  await input("description", "  汇总素材并保留来源  ");
  const next = proposal({ name: "发布素材", description: "汇总素材并保留来源", scope: "private", status: "dispatched", roleId: "materials", taskId: "task-1" });
  let finish!: () => void;
  postReply = async () => { await new Promise<void>((resolve) => { finish = resolve; }); CUR = state(next); return json({ ok: true, msg: "已交办", proposal: next }); };
  await act(() => { button("create-and-dispatch").click(); button("create-and-dispatch").click(); button("dismiss").click(); });
  expect(posts).toEqual([{ url: "/api/assistant/role-proposal", body: { id: "proposal-1", action: "create-and-dispatch", name: "发布素材", description: "汇总素材并保留来源", scope: "private" } }]);
  expect(field("name").disabled).toBe(true);
  expect(button("once").disabled).toBe(true);
  expect(root.querySelector('.nx-as-proposal[aria-busy="true"]')).not.toBeNull();
  await act(async () => { finish(); await tick(); });
  expect(store.assistant.value!.messages[1].roleProposal).toEqual(next);
  expect(gets).toContain("/api/assistant"); expect(gets).toContain("/api/work/items");
  expect(root.querySelectorAll(".nx-as-proposal input, .nx-as-proposal textarea, .nx-as-proposal select")).toHaveLength(0);
  expect([...root.querySelectorAll<HTMLAnchorElement>(".nx-as-proposal a")].map((a) => a.getAttribute("href"))).toEqual(["?tab=work&item=role%3Amaterials", "?tab=work&item=task-1"]);
});

test("create-only accepts unscoped value, validates responsibility, and shows owner directory", async () => {
  await mount(proposal({ kind: "owner", dispatch: false, scopes: [""], project: "docs", directory: "/workspace/docs" }));
  expect(field("scope").value).toBe("");
  expect(button("once")).toBeNull();
  expect(button("create").textContent).toBe("创建角色");
  expect(root.textContent).toContain("/workspace/docs");
  await input("description", "  ");
  expect(button("create").disabled).toBe(true);
  await input("description", "维护文档");
  const next = proposal({ status: "created", dispatch: false, scopes: [""], scope: "", roleId: "docs" });
  postReply = async () => { CUR = state(next); return json({ ok: true, msg: "", proposal: next }); };
  await click("create");
  expect(posts[0].body).toEqual({ id: "proposal-1", action: "create", name: "素材整理", description: "维护文档", scope: "" });
});

test("once sends chosen scope without role edits; dismiss needs no scope", async () => {
  await mount(proposal({ scope: "work" }));
  await input("name", ""); await input("description", "");
  expect(button("once").disabled).toBe(false);
  const next = proposal({ status: "dispatched", scope: "work", taskId: "once-task" });
  postReply = async () => { CUR = state(next); return json({ ok: true, msg: "", proposal: next }); };
  await click("once");
  expect(posts[0].body).toEqual({ id: "proposal-1", action: "once", scope: "work" });
  expect(root.querySelectorAll(".nx-as-proposal a")).toHaveLength(1);
  await mount(proposal({ id: "proposal-2" }));
  postReply = async () => { CUR = state(proposal({ id: "proposal-2", status: "dismissed" })); return json({ ok: true, msg: "", proposal: CUR.messages[1].roleProposal }); };
  await click("dismiss");
  expect(posts[1].body).toEqual({ id: "proposal-2", action: "dismiss" });
  expect(root.textContent).toContain("已忽略");
});

test("every status keeps API errors visible; retry and unknown never expose create", async () => {
  const actions: Record<AssistantRoleProposal["status"], string[]> = {
    pending: ["create-and-dispatch", "create", "once", "dismiss"], preparing: [], retry: ["retry", "dismiss"], unknown: [], created: [], dispatched: [], dismissed: [],
  };
  for (const status of Object.keys(actions) as AssistantRoleProposal["status"][]) {
    render(null, root);
    await mount(proposal({ status, scope: "private", msg: `服务端说明 ${status}`, roleId: "existing-role", taskId: "existing-task" }));
    expect([...root.querySelectorAll(".nx-as-proposal [data-act]")].map((b) => b.getAttribute("data-act"))).toEqual(actions[status]);
    expect(root.textContent).toContain(`服务端说明 ${status}`);
    expect(root.querySelectorAll(".nx-as-proposal a")).toHaveLength(2);
    if (status === "retry" || status === "unknown") expect(root.querySelector('[role="alert"]')?.textContent).toBe(`服务端说明 ${status}`);
  }
});

test("non-2xx proposal updates survive failed refresh; retry only dispatches and preserves failure detail", async () => {
  await mount(proposal({ scope: "private" }));
  const failed = proposal({ scope: "private", status: "retry", roleId: "created-role", msg: "角色已创建，事项未派出" });
  postReply = async () => { assistantReply = async () => json({ msg: "refresh offline" }, 503); return json({ ok: false, msg: "Runner 不可用", proposal: failed }, 503); };
  await click("create-and-dispatch");
  expect(store.assistant.value!.messages[1].roleProposal).toEqual(failed);
  expect(root.textContent).toContain("角色已创建，事项未派出");
  expect(root.textContent).toContain("Runner 不可用");
  expect(button("create-and-dispatch")).toBeNull();
  expect(button("retry").disabled).toBe(false);
  postReply = async () => json({ ok: false, msg: "重试仍不可用", proposal: failed });
  await click("retry");
  expect(posts[1].body).toEqual({ id: "proposal-1", action: "retry" });
  expect(root.querySelector('[role="alert"]')?.textContent).toBe("角色已创建，事项未派出");
  expect(root.textContent).toContain("重试仍不可用");
});

test("create-only failure retries the frozen confirmation without dispatch or new edits", async () => {
  await mount(proposal({ dispatch: false, status: "retry", scope: "private", msg: "创建失败" }));
  expect(button("retry").textContent).toBe("重试创建");
  expect(button("create")).toBeNull();
  expect(button("once")).toBeNull();
  const next = proposal({ dispatch: false, status: "created", scope: "private", roleId: "new-role" });
  postReply = async () => { CUR = state(next); return json({ ok: true, msg: "", proposal: next }); };
  await click("retry");
  expect(posts[0].body).toEqual({ id: "proposal-1", action: "retry" });
  expect(root.textContent).toContain("角色已创建");
});

test("API failure remains visible even when its proposal becomes read-only", async () => {
  for (const status of ["preparing", "unknown", "created", "dispatched", "dismissed"] as const) {
    render(null, root);
    await mount(proposal({ scope: "work" }));
    postReply = async () => { const next = proposal({ scope: "work", status }); CUR = state(next); return json({ ok: false, msg: `失败详情 ${status}`, proposal: next }, 409); };
    await click("create-and-dispatch");
    expect(root.querySelector('.nx-as-proposal')?.getAttribute("data-status")).toBe(status);
    expect(root.querySelector('[role="alert"]')?.textContent).toBe(`失败详情 ${status}`);
    expect(root.querySelectorAll(".nx-as-proposal input")).toHaveLength(0);
  }
});

test("pending conflict links existing role and network error leaves actions available", async () => {
  await mount(proposal({ scope: "work" }));
  const conflict = proposal({ scope: "work", roleId: "archived-role", msg: "已有同职责角色" });
  postReply = async () => { CUR = state(conflict); return json({ ok: false, msg: "已有同职责角色", proposal: conflict }, 409); };
  await click("create-and-dispatch");
  expect(root.textContent).toContain("已有同职责角色");
  expect(root.querySelector(".nx-as-proposal a")?.getAttribute("href")).toBe("?tab=work&item=role%3Aarchived-role");
  await act(() => { root.querySelector<HTMLAnchorElement>(".nx-as-proposal a")!.click(); });
  expect(opened).toEqual(["role:archived-role"]);
  postReply = async () => { throw new Error("offline"); };
  await click("create-and-dispatch");
  expect(root.querySelector('[role="alert"]')?.textContent).toContain("offline");
  expect(button("create-and-dispatch").disabled).toBe(false);
});

test("refresh after mutation waits for older in-flight read then obtains current proposal", async () => {
  CUR = state(proposal({ scope: "work" })); store.assistant.value = CUR;
  const stale = CUR, next = proposal({ scope: "work", status: "created", roleId: "new-role", dispatch: false });
  let release!: () => void;
  assistantReply = async () => { await new Promise<void>((r) => { release = r; }); return json(stale); };
  const oldPoll = store.pollAssistant();
  postReply = async () => { CUR = state(next); assistantReply = undefined; return json({ ok: true, msg: "", proposal: next }); };
  const result = store.submitRoleProposal({ id: "proposal-1", action: "create", scope: "work" });
  await tick(); release(); await oldPoll; await result;
  expect(gets.filter((p) => p === "/api/assistant")).toHaveLength(2);
  expect(store.assistant.value!.messages[1].roleProposal).toEqual(next);
  expect(store.pendingRoleProposals.value.size).toBe(0);
});
