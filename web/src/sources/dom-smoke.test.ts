// W4 来源页冒烟（happy-dom）：飞书回复必须先确认才打 /api/lark/send（取消就不发）；发送失败原文放回输入框、照实说；
// 邮件 tab 只在 sources.gmail 开着时出现；通知流筛选 chip 生效、滚下去时 SSE 新条目先计数不插入，点「N 条新事件」才并入。
// 装 globals 的写法同 new/dom-smoke.test.ts；verify.sh 在 web/ 下单独一个进程跑（WEB_DOM_TEST_FILES）。
import { afterAll, beforeAll, expect, test } from "bun:test";
import { Window } from "happy-dom";

const win = new Window({ url: "http://127.0.0.1:4517/next/?tab=sources" });
const g = globalThis as any;
const KEYS = ["window", "document", "navigator", "location", "history", "localStorage", "sessionStorage", "HTMLElement", "HTMLTextAreaElement", "HTMLInputElement", "HTMLSelectElement", "HTMLDialogElement",
  "Element", "Node", "Text", "Event", "KeyboardEvent", "MouseEvent", "CustomEvent", "matchMedia", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame", "addEventListener", "removeEventListener", "dispatchEvent", "DocumentFragment", "SVGElement"];
const saved: Record<string, unknown> = {};
const calls: { url: string; body: any }[] = [];
let h: any, render: any, act: any;
let sendOk = true;
const CHATS = [
  { chat_id: "oc_1", name: "张三", mode: "p2p", last_text: "周报呢", last_ts: Date.now() - 60_000, last_sender: "张三", unread: 2 },
  { chat_id: "oc_2", name: "产品群", mode: "group", last_text: "上线了", last_ts: Date.now() - 120_000, last_sender: "李四", unread: 0 },
];
const FEED = [
  { ts: "2026-11-04T09:00:00Z", kind: "notify", source: "lark", text: "张三：周报呢", channels: ["macos"] },
  { ts: "2026-11-04T08:00:00Z", kind: "log", source: "github", text: "PR #1 有新评论", detail: "细节在这" },
  { ts: "2026-11-04T07:02:00Z", kind: "notify", source: "dispatch", text: "❌ 编码任务结束 [p2] 加 multiply\n退出码 1，分支 ownward/a", channels: [] },
  { ts: "2026-11-04T07:01:00Z", kind: "notify", source: "dispatch", text: "❌ 编码任务结束 [p2] 加 multiply\n退出码 1，分支 ownward/b", channels: [] },
];
const reply = (url: string, method: string): { status: number; body: unknown } => {
  const p = url.split("?")[0];
  if (p === "/api/lark/chats") return { status: 200, body: CHATS };
  if (p === "/api/lark/messages") return { status: 200, body: [{ id: "om_1", sender: "张三", ts: String(Date.now() - 60_000), text: "周报呢", mine: false }] };
  if (p === "/api/lark/send") return sendOk ? { status: 200, body: { ok: true, msg: "已发送" } } : { status: 500, body: { ok: false, msg: "lark-cli 没登录" } };
  if (p === "/api/calendar/today") return { status: 200, body: [] };
  if (p === "/api/actions") return { status: 200, body: [] };
  if (p === "/api/feed") return { status: 200, body: FEED };
  return { status: 200, body: method === "GET" ? [] : { ok: true } };
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

beforeAll(async () => {
  for (const k of KEYS) { saved[k] = g[k]; const v = (win as any)[k]; g[k] = typeof v === "function" && /^[a-z]/.test(k) ? v.bind(win) : v; }
  saved.fetch = g.fetch;
  g.fetch = async (url: string, init?: RequestInit) => {
    calls.push({ url: String(url), body: init?.body ? JSON.parse(String(init.body)) : null });
    const r = reply(String(url), init?.method || "GET");
    return new Response(JSON.stringify(r.body), { status: r.status });
  };
  ({ h, render } = await import("preact"));
  ({ act } = await import("preact/test-utils"));
  // 整目录合跑时 router.ts 是上一个文件加载的：按这个文件的 location 重来一遍（评审 L1）
  (await import("../router.ts")).resetRouteForTests();
});
afterAll(() => { for (const k of Object.keys(saved)) g[k] = saved[k]; win.close(); });

const mount = async (node: unknown) => { const root = document.createElement("div"); document.body.appendChild(root); await act(() => render(node, root)); return root; };
const setVal = (el: Element | null, v: string) => { const x = el as HTMLTextAreaElement; x.value = v; x.dispatchEvent(new Event("input", { bubbles: true })); };
const click = (el: Element | null | undefined) => { if (!el) throw new Error("没找到要点的元素"); (el as HTMLElement).click(); };
/** 一次点击后面跟着 effect → fetch → setState 好几跳；分几次 act 冲刷，免得断言跑在渲染前面 */
const settle = async () => { for (let i = 0; i < 4; i++) await act(async () => { await sleep(30); }); };
const sends = () => calls.filter((c) => c.url === "/api/lark/send");

test("飞书：点发送先出确认（不发）；取消回到输入框；确认才 POST /api/lark/send {chat_id, text}", async () => {
  const { LarkTab } = await import("./LarkTab.tsx");
  const root = await mount(h(LarkTab, {}));
  await settle();
  expect([...root.querySelectorAll(".nx-src-row-name")].map((x) => x.textContent)).toEqual(["张三", "产品群"]);
  expect(root.querySelector(".nx-src-unread")?.textContent).toBe("2");
  await act(async () => { click(root.querySelector(".nx-src-row-main")); }); await settle();
  expect(root.querySelector(".nx-src-bubble")?.textContent).toContain("周报呢");
  // 打开即已读：列表上的未读角标乐观清掉
  expect(root.querySelector(".nx-src-unread")).toBeNull();

  await act(async () => { setVal(root.querySelector(".nx-src-input"), "晚点发你"); await sleep(5); });
  await act(async () => { click(root.querySelector('[data-act="send"]')); await sleep(10); });
  expect(sends().length).toBe(0);
  expect(root.querySelector(".nx-src-confirm .nx-src-quote")?.textContent).toBe("晚点发你");
  // 取消：不发，原文还在输入框
  await act(async () => { click(root.querySelector(".nx-src-confirm .nx-btn.ghost")); await sleep(10); });
  expect(sends().length).toBe(0);
  expect((root.querySelector(".nx-src-input") as HTMLTextAreaElement).value).toBe("晚点发你");
  // Enter 也只是进确认，不直接发
  await act(async () => { root.querySelector(".nx-src-input")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); await sleep(10); });
  expect(sends().length).toBe(0);
  expect(root.querySelector(".nx-src-confirm")).not.toBeNull();
  await act(async () => { click(root.querySelector('[data-act="confirm-send"]')); }); await settle();
  expect(sends().map((c) => c.body)).toEqual([{ chat_id: "oc_1", text: "晚点发你" }]);
  expect((root.querySelector(".nx-src-input") as HTMLTextAreaElement).value).toBe("");
  render(null, root);
});

test("飞书：发送失败 → 原文放回输入框、气泡写明没发出去，不假装成功", async () => {
  sendOk = false; calls.length = 0;
  const { LarkTab } = await import("./LarkTab.tsx");
  const root = await mount(h(LarkTab, {}));
  await settle();
  await act(async () => { click(root.querySelector(".nx-src-row-main")); }); await settle();
  await act(async () => { setVal(root.querySelector(".nx-src-input"), "收到"); await sleep(5); });
  await act(async () => { click(root.querySelector('[data-act="send"]')); await sleep(10); });
  await act(async () => { click(root.querySelector('[data-act="confirm-send"]')); }); await settle();
  expect(sends().length).toBe(1);
  expect((root.querySelector(".nx-src-input") as HTMLTextAreaElement).value).toBe("收到");
  expect(root.textContent).toContain("没发出去：lark-cli 没登录");
  sendOk = true;
  render(null, root);
});

test("来源页：展示飞书与通知流 tab；点 tab 记住上次看的", async () => {
  const { daemonState } = await import("../state.ts");
  daemonState.value = { now: "", pid: 1, queue: 0, sources: { lark: true } };
  const { SourcesPage } = await import("./SourcesPage.tsx");
  const root = await mount(h(SourcesPage, {}));
  expect([...root.querySelectorAll(".nx-src-head [role=tab]")].map((x) => x.textContent)).toEqual(["飞书", "外部会话", "通知流"]);
  await act(async () => { click(root.querySelector('[data-tab="feed"]')); await sleep(30); });
  expect(localStorage.getItem("ownward-next-sources-tab")).toBe("feed");
  expect(root.querySelector(".nx-feed")).not.toBeNull();
  render(null, root);
});

test("通知流：筛选 chip；滚下去时新事件先计数，点「N 条新事件」才并入", async () => {
  const { feed } = await import("../state.ts");
  feed.value = [];
  const { FeedTab } = await import("./FeedTab.tsx");
  const root = await mount(h(FeedTab, {}));
  await settle();
  // 连续同一句折成一条 ×2：失败字形危险色、emoji 剥掉、[p2] 是标签段、右侧「已通知」；点 ×2 展开看各次（分支号逐条在）
  expect(root.querySelectorAll(".nx-feed-item").length).toBe(3);
  const folded = root.querySelector('.nx-feed-item[data-tone="fail"]') as HTMLElement;
  expect(folded.querySelector(".nx-glyph")?.getAttribute("data-tone")).toBe("danger");
  expect(folded.querySelector(".nx-feed-text")?.textContent).toBe("编码任务结束 p2 加 multiply");
  expect(folded.querySelector(".nx-feed-tag")?.textContent).toBe("p2");
  // /api/feed 是文件顺序（旧在前），界面倒过来：列表最前的是 b
  expect(folded.querySelector(".nx-feed-sub")?.textContent).toBe("退出码 1，分支 ownward/b");
  expect(folded.querySelector(".nx-feed-sq")?.getAttribute("aria-label")).toBe("派发");
  await act(async () => { click(folded.querySelector(".nx-feed-n")); await sleep(5); });
  expect([...folded.querySelectorAll(".nx-feed-times li .nx-feed-sub")].map((x) => x.textContent)).toEqual(["退出码 1，分支 ownward/b", "退出码 1，分支 ownward/a"]);
  // 展开后每一次都有自己的字形（失败的那几条照样是 ✕）
  expect([...folded.querySelectorAll(".nx-feed-times li .nx-glyph")].map((x) => x.getAttribute("data-tone"))).toEqual(["danger", "danger"]);
  const kindChip = (label: string) => [...root.querySelectorAll(".nx-feed-filters .nx-chip")].find((x) => x.textContent === label);
  await act(async () => { click(kindChip("仅记录")); await sleep(5); });
  expect([...root.querySelectorAll(".nx-feed-text")].map((x) => x.textContent)).toEqual(["PR #1 有新评论"]);
  // 详情展开
  await act(async () => { click(root.querySelector(".nx-feed-more")); await sleep(5); });
  expect(root.querySelector(".nx-feed-detail")?.textContent).toBe("细节在这");
  await act(async () => { click(kindChip("全部")); await sleep(5); });
  // 人在看旧的：SSE 来一条，不插入，只出按钮
  const sc = root.querySelector(".nx-feed-scroll") as HTMLElement;
  Object.defineProperty(sc, "scrollTop", { value: 400, writable: true, configurable: true });
  await act(async () => { feed.value = [{ ts: "2026-11-04T10:00:00Z", kind: "notify", source: "gmail", text: "新邮件" }]; await sleep(10); });
  expect(root.querySelectorAll(".nx-feed-item").length).toBe(3);
  expect(root.querySelector(".nx-feed-newbtn")?.textContent).toBe("↑ 1 条新事件");
  await act(async () => { click(root.querySelector(".nx-feed-newbtn")); await sleep(10); });
  expect(root.querySelectorAll(".nx-feed-item").length).toBe(4);
  expect(root.querySelector(".nx-feed-text")?.textContent).toBe("新邮件");
  expect(root.querySelector(".nx-feed-newbtn")).toBeNull();
  render(null, root);
});

test("通知流点击站内任务或主助手事卡通知时直接 SPA 跳转（不新开窗口）", async () => {
  const { feed } = await import("../state.ts");
  const { navigate, route } = await import("../router.ts");
  const { FeedTab } = await import("./FeedTab.tsx");
  navigate({ tab: "plugins", item: "sources" });
  feed.value = [
    {
      id: "f-card",
      ts: "2026-12-07T10:02:00Z",
      kind: "notify",
      source: "assistant",
      text: "❓ Ownward 需要你确认\n发布范围",
      threadId: "u-feed-1",
      route: "/?tab=work&item=as%3Au-feed-1",
      channels: ["macos"],
    },
    {
      id: "f-task",
      ts: "2026-12-07T10:01:00Z",
      kind: "notify",
      source: "dispatch",
      text: "✅ 编码任务结束 [ownward] 修复通知",
      taskId: "20261207-feed1",
      link: "http://localhost:4517/?tab=work&item=20261207-feed1&view=chat",
      channels: ["macos"],
    },
  ];
  const root = await mount(h(FeedTab, {}));
  await settle();
  const links = [...root.querySelectorAll<HTMLAnchorElement>(".nx-feed-text a")];
  const cardLink = links.find((a) => a.getAttribute("href") === "?tab=work&item=as%3Au-feed-1")!;
  const taskAnchor = links.find((a) => a.getAttribute("href") === "?tab=work&item=20261207-feed1")!;
  expect(cardLink).toBeTruthy();
  expect(cardLink.getAttribute("target")).toBeNull();
  expect(taskAnchor).toBeTruthy();
  expect(taskAnchor.getAttribute("target")).toBeNull();

  await act(async () => {
    cardLink.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
    await sleep(5);
  });
  expect(route.value).toMatchObject({ tab: "work", item: "as:u-feed-1" });

  await act(async () => {
    taskAnchor.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
    await sleep(5);
  });
  expect(route.value).toMatchObject({ tab: "work", item: "20261207-feed1" });
  render(null, root);
});
