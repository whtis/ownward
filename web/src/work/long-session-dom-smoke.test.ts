// W5 性能（happy-dom）：1000 条消息的会话，主对话只铺最后 SEG_PAGE 段、过程只铺一轮的最后 SEG_ITEM_CAP 项——
// DOM 规模跟会话长度脱钩；「显示更早」照样能翻。真浏览器里的帧时间见汇报（CDP Performance 采样，dev-next 的 20261104-dmlg / dmlt）。
import { afterAll, beforeAll, expect, test } from "bun:test";
import { Window } from "happy-dom";

const win = new Window({ url: "http://127.0.0.1:4517/?tab=work&item=long&view=chat" });
const g = globalThis as any;
const KEYS = ["window", "document", "navigator", "location", "history", "localStorage", "sessionStorage", "HTMLElement", "HTMLInputElement", "HTMLTextAreaElement", "Element", "Node", "Text", "Event", "KeyboardEvent", "MouseEvent",
  "CustomEvent", "matchMedia", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame", "addEventListener", "removeEventListener", "dispatchEvent", "DocumentFragment", "SVGElement", "ResizeObserver"];
const saved: Record<string, unknown> = {};
let h: any, render: any, act: any;
beforeAll(async () => {
  for (const k of KEYS) { saved[k] = g[k]; const v = (win as any)[k]; g[k] = typeof v === "function" && /^[a-z]/.test(k) ? v.bind(win) : v; }
  saved.fetch = g.fetch; g.fetch = async () => new Response("{}", { status: 200 });
  ({ h, render } = await import("preact"));
  ({ act } = await import("preact/test-utils"));
  (await import("../router.ts")).resetRouteForTests();
});
afterAll(() => { for (const k of Object.keys(saved)) g[k] = saved[k]; win.close(); });

const ts = (i: number) => new Date(Date.UTC(2026, 10, 4, 0, 0, i)).toISOString();
/** turns 轮、每轮 per 条（1 问 + 工具来回 + 1 条结论） */
function messages(turns: number, per: number) {
  const out: any[] = [];
  for (let n = 0; n < turns; n++) {
    out.push({ role: "user", text: `第 ${n} 轮的问题`, ts: ts(out.length) });
    for (let k = 1; k < per - 1; k++) out.push(k % 2 ? { role: "assistant", text: "", tools: [{ name: "Read", input: { file_path: `src/f${k}.ts` } }], ts: ts(out.length) } : { role: "tool", name: "Read", text: `读到第 ${k} 个文件`, ts: ts(out.length) });
    out.push({ role: "assistant", text: `第 ${n} 轮结论`, ts: ts(out.length) });
  }
  return out;
}
const dev = (msgs: any[]) => ({ messages: msgs, turn: "idle", control: "ownward", backend: "claude", queued: [], pending: [], omitted: 0 });

test("1000 条 / 50 轮：主对话 50 段全铺，DOM 只跟段数走（每段只有问与结论 + 一行过程入口）", async () => {
  const { conversationModel } = await import("../conversation/view-model.ts");
  const { ChatView } = await import("./ChatView.tsx");
  const msgs = messages(50, 20);
  expect(msgs.length).toBe(1000);
  const model = conversationModel({ messages: msgs });
  const root = document.createElement("div"); document.body.appendChild(root);
  const t0 = performance.now();
  await act(() => render(h(ChatView, { model, dev: dev(msgs), agent: "Owner", sessionId: "long", activeTurn: null, error: "" }), root));
  const ms = performance.now() - t0;
  expect(root.querySelectorAll(".nx-seg").length).toBe(50);
  expect(root.querySelectorAll(".nx-msg").length).toBe(100);
  expect(root.querySelectorAll(".nx-proc-entry").length).toBe(50);
  expect(root.getElementsByTagName("*").length).toBeLessThan(1200);
  expect(ms).toBeLessThan(1500);   // happy-dom 很慢，这里只防数量级的退化
  render(null, root);
});

test("1000 条 / 500 轮：主对话只铺最后 60 段，「显示更早的 440 段」一次加一页", async () => {
  const { conversationModel } = await import("../conversation/view-model.ts");
  const { ChatView } = await import("./ChatView.tsx");
  const { segLimit, SEG_PAGE } = await import("../state/session.ts");
  segLimit.value = SEG_PAGE;
  const msgs = messages(500, 2);
  const model = conversationModel({ messages: msgs });
  const root = document.createElement("div"); document.body.appendChild(root);
  await act(() => render(h(ChatView, { model, dev: dev(msgs), agent: "Owner", sessionId: "long", activeTurn: null, error: "" }), root));
  expect(root.querySelectorAll(".nx-seg").length).toBe(SEG_PAGE);
  const more = root.querySelector(".nx-more .nx-btn") as HTMLElement;
  expect(more.textContent).toContain(String(500 - SEG_PAGE));
  await act(() => more.click());
  expect(root.querySelectorAll(".nx-seg").length).toBe(SEG_PAGE * 2);
  // 段的 key 是绝对下标：翻页前后最后一段还是同一个节点（不重建、滚动位置不跳）
  expect(root.querySelector(".nx-seg:last-child")?.getAttribute("data-turn")).toBe("998");
  render(null, root);
  segLimit.value = SEG_PAGE;
});

test("一轮里 1000 条：过程只铺最后一窗，前面折成「更早的 N 项」", async () => {
  const { conversationModel } = await import("../conversation/view-model.ts");
  const { ProcessView } = await import("./ProcessView.tsx");
  const msgs = messages(1, 1000);
  const model = conversationModel({ messages: msgs });
  const root = document.createElement("div"); document.body.appendChild(root);
  await act(() => render(h(ProcessView, { model, dev: dev(msgs), k: 0, onPick: () => {} }), root));
  const n = root.getElementsByTagName("*").length;
  expect(n).toBeLessThan(1500);
  expect(root.textContent).toMatch(/更早|显示全部|展开/);
  render(null, root);
});
