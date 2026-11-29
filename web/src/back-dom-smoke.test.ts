// W10 回退一条链（happy-dom；DESIGN §8）：Esc、头部「‹」、浏览器后退三者一致——
// ① router：navigate 把来处写进 history.state（from / depth / via），同一件事里开面板 depth +1，popstate 回放，replace 不动，没有 state 就没有来处 → 回收件箱；
// ② 桌面：主助手卡 → 会话（头部「‹ 主助手」）→ Esc 回到那张卡且该块 data-focus；浏览器后退落同一处；
// ③ 桌面：从收件箱点一行进会话，Esc 不动（§11.1 主区永远有内容）、‹ 不显示；今日页 → 主助手页 → Esc 回今日；
// ④ 桌面：今日 → 左轨「工作」→ 默认选中的那件事不是人点进来的（fresh）：‹ 不显示、Esc 不动；
// ⑤ 手机宽度（390）：列表 → 一行 → Esc 回列表页；主助手卡 → 会话 → Esc 回那张卡。
// 往 globalThis 装整套 DOM：verify.sh 按 *dom-smoke.test.ts 单独一个 bun 进程跑。
import { afterAll, beforeAll, expect, test } from "bun:test";
import { Window } from "happy-dom";
import type { AssistantState } from "./types.ts";

const win = new Window({ url: "http://127.0.0.1:4517/?tab=work&item=assistant" });
const g = globalThis as any;
const KEYS = ["window", "document", "navigator", "location", "history", "localStorage", "sessionStorage", "HTMLElement", "HTMLTextAreaElement", "HTMLInputElement", "HTMLSelectElement", "HTMLDialogElement",
  "Element", "Node", "Text", "Event", "KeyboardEvent", "MouseEvent", "CustomEvent", "PopStateEvent", "matchMedia", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame", "addEventListener", "removeEventListener", "dispatchEvent", "DocumentFragment", "SVGElement"];
const saved: Record<string, unknown> = {};
let h: any, render: any, act: any;
const T1 = "20261104-ops1";
const ST: AssistantState = { messages: [
  { id: "u1", role: "user", text: "把上面链接文档的内容写入到下面文档中", ts: "2026-11-04T08:15:00Z" },
  { id: "a1", role: "assistant", text: "交给业务运营按规则把内容写入目标飞书文档", ts: "2026-11-04T08:15:10Z", replyTo: "u1", dispatch: { taskId: T1, roleName: "业务运营", mode: "new" } },
  { id: "u2", role: "user", text: "日报编号不对", ts: "2026-11-04T09:00:00Z" },
  { id: "a2", role: "assistant", text: "拿不准交给谁", ts: "2026-11-04T09:00:05Z", replyTo: "u2", ask: { instruction: "改日报编号，交给谁？", options: [{ roleId: "erp", name: "ERP Owner" }] } },
] };
const card = (id: string, column: string, o: Record<string, unknown> = {}) => ({
  id, kind: "task", title: `标题 ${id}`, who: { roleName: "业务运营", project: "ops" }, column, reason: "", pending: 0, nodes: [], conclusion: "", lastAt: Date.now() - 60_000, links: { sessionId: id }, seen: true, fresh: false, acts: [], ...o,
});
const ITEMS = [card(T1, "running"), card("b", "needs-you", { reason: "待批准", pending: 1, seen: false }), card("c", "running")];   // b 没看过才算「需要你」（§11.1 默认选中它）
const reply = (url: string): unknown => {
  if (url === "/api/assistant") return ST;
  if (url === "/api/work/items") return { items: ITEMS, columns: { "needs-you": 1, running: 2, done: 0 }, generatedAt: "" };
  if (url.startsWith("/api/work/items/")) { const id = decodeURIComponent(url.slice("/api/work/items/".length)); return { ok: true, id, card: ITEMS.find((x) => x.id === id) || null, item: null, threads: [] }; }
  if (url.startsWith("/api/dev/messages")) return { messages: [{ role: "user", text: "写文档", ts: "2026-11-04T08:15:20Z" }], turn: "idle", control: "ownward", backend: "claude", queued: [], pending: [] };
  if (url === "/api/dev/recent") return [];
  if (url === "/api/roles") return { ok: true, roles: [] };
  if (url === "/api/work/role-sessions") return { ok: true, items: [], nextCursor: null, total: 0, roles: [] };
  if (url === "/api/sessions/archived") return { ok: true, archived: {} };   // 归档 truth 已确认：未归档栏才会把看板卡并进来
  return { ok: true };
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** 等到 pred 为真（最多 ~3s）；每轮过一个 act，让 signal → 重画 → effect 走完 */
const until = async (pred: () => unknown) => { for (let i = 0; i < 150 && !pred(); i++) await act(async () => { await sleep(20); }); expect(!!pred()).toBe(true); };
const esc = async () => { await act(async () => { document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); await sleep(10); }); };
const click = async (sel: string) => { const el = document.querySelector(sel) as HTMLElement | null; expect({ sel, found: !!el }).toEqual({ sel, found: true }); await act(async () => { el!.click(); await sleep(10); }); };

let root: HTMLElement;
let R: typeof import("./router.ts");
/** 像刷新 / 直接打开一样落到某个地址：history.state 清空、router 重来一遍，再挂工作页 */
async function openAt(path: string) {
  if (root) render(null, root);
  history.replaceState(null, "", path);
  R.resetRouteForTests();
  (await import("./state/work.ts")).setFilter({ mode: "inbox", query: "", role: "" });   // 上一个用例进过主助手，列表被切到「全部」
  const { WorkPage } = await import("./work/WorkPage.tsx");
  root = document.createElement("div"); document.body.appendChild(root);
  await act(async () => { render(h(WorkPage, {}), root); await sleep(20); });
}

beforeAll(async () => {
  for (const k of KEYS) { saved[k] = g[k]; const v = (win as any)[k]; g[k] = typeof v === "function" && /^[a-z]/.test(k) ? v.bind(win) : v; }
  saved.CSS = g.CSS; g.CSS = { escape: (s: string) => s.replace(/[^\w-]/g, (c) => `\\${c}`) };   // happy-dom 没有 CSS.escape（主助手定位某一块用）
  saved.fetch = g.fetch;
  g.fetch = async (url: string) => new Response(JSON.stringify(reply(String(url).split("?")[0]!)), { status: 200 });
  ({ h, render } = await import("preact"));
  ({ act } = await import("preact/test-utils"));
  R = await import("./router.ts");
  R.resetRouteForTests();
  // Esc 走真实的快捷键绑定 → app.tsx escBack（同生产）
  const { bindShortcuts } = await import("./shortcuts.ts");
  const { escBack } = await import("./app.tsx");
  bindShortcuts({ go: (tab) => R.navigate({ tab }), back: escBack, openNew: () => {}, openSearch: () => {} }, document);
});
afterAll(() => { for (const k of Object.keys(saved)) g[k] = saved[k]; win.close(); });

test("router：来处进 history.state；同一件事里开面板 depth +1；popstate 回放；replace 不动；goBack = history.go(-depth)", () => {
  const { navigate, route, whence, backPlace, goBack } = R;
  expect(whence.value).toBeNull();                                   // 直接打开：没有来处
  navigate({ item: "as:u1" }, { replace: true });                    // 主助手卡进会话前：当前地址 replace 成那张卡
  expect(location.search).toBe("?tab=work&item=as%3Au1");
  expect(history.state).toBeNull();
  navigate({ item: "t1" });
  expect(history.state).toEqual({ from: R.parseRoute("?tab=work&item=as%3Au1"), depth: 1, via: "主助手" });
  expect(backPlace(false)).toBe("主助手");
  navigate({ drawer: "process" }); expect(history.state.depth).toBe(2);
  navigate({ drawer: "off" }); expect(history.state.depth).toBe(3);
  navigate({ item: "t1", drawer: "off" }, { replace: true }); expect(history.state.depth).toBe(3);   // replace：还是这条历史
  history.back();                                                    // 浏览器后退一步：回到开着面板那条，来处跟着回放
  expect(route.value.drawer).toBe("process");
  expect(whence.value).toMatchObject({ depth: 2, via: "主助手" });
  goBack();                                                          // 回到来处 = 一步退到那张卡
  expect(location.search).toBe("?tab=work&item=as%3Au1");
  expect(route.value.item).toBe("as:u1");
  expect(whence.value).toBeNull();
  expect(backPlace(false)).toBe("");
  // 刷新后没有 state：没有来处 → 回收件箱
  navigate({ item: "t1" });
  history.replaceState(null, "", location.href);
  R.resetRouteForTests();
  expect(whence.value).toBeNull();
  goBack();
  expect(location.search).toBe("?tab=work");
});

test("桌面：主助手卡 → 会话（头部「‹ 主助手」）→ Esc 回到那张卡、该块 data-focus；浏览器后退落同一处", async () => {
  await openAt("/?tab=work&item=assistant");
  await until(() => document.querySelector(".nx-as-card"));
  await click(".nx-as-card");
  expect(location.search).toBe(`?tab=work&item=${T1}`);
  expect(history.state).toMatchObject({ from: { item: "as:u1" }, depth: 1, via: "主助手" });
  await until(() => document.querySelector('.nx-head .nx-back[data-from="true"]'));
  const back = document.querySelector(".nx-head .nx-back")!;
  expect(back.textContent).toBe("‹主助手");
  expect(back.getAttribute("aria-label")).toBe("返回主助手");
  await esc();
  expect(location.search).toBe("?tab=work&item=as%3Au1");
  await until(() => document.querySelector('.nx-as-block[data-focus="true"]'));
  expect(document.querySelector('.nx-as-block[data-focus="true"]')?.getAttribute("data-key")).toBe("u1");
  expect(document.querySelector(".nx-head")).toBeNull();            // 会话页没了
  // 再进一次，这回按浏览器后退：同一处
  await click(".nx-as-card");
  expect(location.search).toBe(`?tab=work&item=${T1}`);
  await act(async () => { history.back(); await sleep(10); });
  expect(location.search).toBe("?tab=work&item=as%3Au1");
  await until(() => document.querySelector('.nx-as-block[data-focus="true"][data-key="u1"]'));
  // 主助手页本身：来处是列表（桌面不算）→ ‹ 不显示；Esc 回收件箱（主助手是特殊页）
  expect(document.querySelector('.nx-back[data-from="true"]')).toBeNull();
  await esc();
  expect(R.route.value.item === null || !R.route.value.item.startsWith("as:")).toBe(true);
});

test("桌面：从收件箱点一行进会话，Esc 不动、‹ 不显示；今日页 → 主助手页 → ‹ 今日 / Esc 回今日", async () => {
  await openAt("/?tab=work&item=b");
  // 右栏默认关：走真实入口打开事项栏，再从栏里点行
  await click(".nx-rw-matters-toggle");
  await until(() => document.querySelector('#nx-role-matters .nx-row[data-id="c"]'));
  await click('#nx-role-matters .nx-row[data-id="c"]');
  expect(location.search).toBe("?tab=work&item=c");
  expect(history.state).toMatchObject({ from: { item: "b" }, depth: 1, via: "收件箱" });
  expect(R.backPlace()).toBe("");
  await until(() => document.querySelector(".nx-head .nx-back"));
  expect(document.querySelector('.nx-back[data-from="true"]')).toBeNull();
  // 先关掉右栏 sheet，再测普通一件事的 Esc：它不该回退（不是 sheet 在拦）
  await click(".nx-rw-matters-toggle");
  await until(() => !document.querySelector("#nx-role-matters"));
  await esc();
  expect(location.search).toBe("?tab=work&item=c");                 // 桌面上普通一件事：Esc 不把它清掉
  // 今日页「去回复主助手」= navigate({ tab: "work", item: "assistant" })
  await openAt("/?tab=today");
  await act(async () => { R.navigate({ tab: "work", item: "assistant" }); await sleep(20); });
  expect(history.state).toMatchObject({ from: { tab: "today" }, depth: 1, via: "今日" });
  await until(() => document.querySelector('.nx-item-head .nx-back[data-from="true"]'));
  expect(document.querySelector(".nx-item-head .nx-back")!.textContent).toBe("‹今日");
  await esc();
  expect(location.search).toBe("?tab=today");
});

test("桌面：今日 → 左轨「工作」→ 默认角色聊天：没有假来处，Esc 不清空聊天", async () => {
  localStorage.removeItem("ownward-role-workspace-role");
  localStorage.removeItem("ownward-role-workspace-items");
  await openAt("/?tab=today");
  render(null, root);                                                              // 今日页上没有工作页（App 按 tab 挂载）
  await act(async () => { R.navigate({ tab: "work" }); await sleep(10); });      // 左轨点「工作」：换 tab 这条本身有来处
  expect(history.state).toMatchObject({ from: { tab: "today" }, depth: 1, via: "今日" });
  const { WorkPage } = await import("./work/WorkPage.tsx");
  await act(async () => { render(h(WorkPage, {}), root); await sleep(20); });   // 切到工作页：挂载 → §11.1 默认选中（replace, fresh）
  await until(() => R.route.value.item);
  expect(location.search).toBe("?tab=work&item=assistant");
  expect(history.state).toBeNull();
  expect(R.whence.value).toBeNull();
  expect(R.backPlace()).toBe("");
  await until(() => document.querySelector(".nx-item-head .nx-back"));
  expect(document.querySelector('.nx-back[data-from="true"]')).toBeNull();
  const before = location.search;
  await esc();
  expect(location.search).toBe(before);                                            // 桌面普通一件事：Esc 不动，也不回今日
  expect(R.route.value.tab).toBe("work");
});

test("手机宽度（390）：列表 → 一行 → Esc 回列表页；主助手卡 → 会话 → Esc 回那张卡", async () => {
  win.happyDOM.setViewport({ width: 390, height: 844 });
  const { isPhone } = await import("./viewport.ts");
  expect(isPhone()).toBe(true);
  await openAt("/?tab=work");
  await until(() => document.querySelector(".nx-rw-role"));
  await act(async () => { await sleep(100); });
  expect(location.search).toBe("?tab=work");                        // 手机：角色列表页不自动选中
  await click('.nx-role-list .nx-row[data-id="c"]');
  await until(() => R.route.value.item);
  expect(R.route.value.item).not.toBeNull();
  expect(R.backPlace()).toBe("工作列表");                              // 列表是一页，算来处
  await until(() => document.querySelector(".nx-head .nx-back"));
  expect(document.querySelector(".nx-head .nx-back")!.getAttribute("aria-label")).toBe("返回工作列表");
  await esc();
  expect(location.search).toBe("?tab=work");                        // 回到列表页，不是空主区
  expect(R.route.value.item).toBeNull();
  await act(async () => { await sleep(100); });
  expect(R.route.value.item).toBeNull();                             // 异步列表更新也不把人拉回旧会话
  // 底栏「对话」→ 主助手 → 卡 → 会话 → Esc 回那张卡
  await act(async () => { R.navigate({ tab: "work", item: "assistant", drawer: null, turn: null }); await sleep(20); });
  await until(() => document.querySelector(".nx-as-card"));
  await click(".nx-as-card");
  expect(location.search).toBe(`?tab=work&item=${T1}`);
  await until(() => document.querySelector('.nx-head .nx-back[data-from="true"]'));
  expect(document.querySelector(".nx-head .nx-back")!.textContent).toBe("‹主助手");
  await esc();
  expect(location.search).toBe("?tab=work&item=as%3Au1");
  await until(() => document.querySelector('.nx-as-block[data-focus="true"][data-key="u1"]'));
  render(null, root);
});


test("desktop sidebar links preserve browser history without impersonating an assistant card", async () => {
  win.happyDOM.setViewport({ width: 1440, height: 900 });
  await openAt("/?tab=work&item=assistant");
  await until(() => document.querySelector('[data-work-sidebar] [data-id="c"]'));
  await click('[data-work-sidebar] [data-id="c"]');
  expect(R.route.value.item).toBe("c");
  expect(history.state).toMatchObject({ from: { item: "assistant" }, via: R.WORK_SIDEBAR });
  expect(R.backPlace()).toBe("");
  await esc();
  expect(R.route.value.item).toBe("c");
  await act(async () => { history.back(); await sleep(10); });
  expect(R.route.value.item).toBe("assistant");
  render(null, root);
});
