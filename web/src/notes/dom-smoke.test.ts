// 笔记 tab 冒烟（happy-dom）：深链打开一篇 → 阅读视图勾待办 → 保存回 409「磁盘上被改过」：
// 出横幅、自动保存停下、不会自己再发一次覆盖；点「用我的覆盖」才带磁盘现在的 mtime 当新基线再存；「重载」要先确认，确认后读磁盘版本。
// 跑法同 new/dom-smoke.test.ts：verify.sh 在 web/ 下单独一个进程跑（WEB_DOM_TEST_FILES）。
import { afterAll, beforeAll, expect, test } from "bun:test";
import { Window } from "happy-dom";

const win = new Window({ url: "http://127.0.0.1:4517/next/?tab=notes&path=notes%2Fa.md" });
const g = globalThis as any;
const KEYS = ["window", "document", "navigator", "location", "history", "localStorage", "sessionStorage", "HTMLElement", "HTMLTextAreaElement", "HTMLInputElement", "HTMLSelectElement", "HTMLDialogElement",
  "Element", "Node", "Text", "Event", "KeyboardEvent", "MouseEvent", "CustomEvent", "matchMedia", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame", "addEventListener", "removeEventListener", "dispatchEvent", "DocumentFragment", "SVGElement"];
const saved: Record<string, unknown> = {};
const calls: { url: string; body: any }[] = [];
let h: any, render: any, act: any;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** 等到条件成立（最多 1s）：打开一篇要走 列表 → 偏好 → 读文件 三次往返，固定睡眠在机器忙时不稳 */
const until = async (ok: () => boolean) => { for (let i = 0; i < 50 && !ok(); i++) await act(async () => { await sleep(20); }); };

const disk = { text: "# A\n- [ ] 第一件\n", mtime: 100 };
let saveReplies: { status: number; body: unknown }[] = [];
const reply = (url: string, body: any): { status: number; body: unknown } => {
  const p = url.split("?")[0];
  if (p === "/api/vault/list") return { status: 200, body: { root: "/v", dirs: ["notes"], files: [[0, "a", 1]] } };
  if (p === "/api/vault/prefs") return { status: 200, body: { ok: true, recent: body ? [{ path: "/v/notes/a.md", at: "2026-11-04T00:00:00Z" }] : [], pinned: [] } };
  if (p === "/api/vault/file") return { status: 200, body: { ok: true, ...disk } };
  if (p === "/api/vault/backlinks") return { status: 200, body: { ok: true, hits: [], skipped: 0 } };
  if (p === "/api/vault/save") return saveReplies.shift() || { status: 500, body: { ok: false, msg: "没有预置回包" } };
  return { status: 200, body: { ok: true } };
};
const saves = () => calls.filter((c) => c.url === "/api/vault/save");

beforeAll(async () => {
  for (const k of KEYS) { saved[k] = g[k]; const v = (win as any)[k]; g[k] = typeof v === "function" && /^[a-z]/.test(k) ? v.bind(win) : v; }
  saved.fetch = g.fetch;
  g.fetch = async (url: string, init?: RequestInit) => {
    const body = init?.body ? JSON.parse(String(init.body)) : null;
    calls.push({ url: String(url), body });
    const r = reply(String(url), body);
    return new Response(JSON.stringify(r.body), { status: r.status });
  };
  ({ h, render } = await import("preact"));
  ({ act } = await import("preact/test-utils"));
  // 整目录合跑时 router.ts 是上一个文件加载的：按这个文件的 location 重来一遍（评审 L1）
  (await import("../router.ts")).resetRouteForTests();
});
afterAll(() => { for (const k of Object.keys(saved)) g[k] = saved[k]; win.close(); });

const mount = async (node: unknown) => { const root = document.createElement("div"); document.body.appendChild(root); await act(() => render(node, root)); return root; };
const btn = (root: Element, text: string) => [...root.querySelectorAll("button")].find((b) => b.textContent?.trim() === text) as HTMLButtonElement | undefined;

test("409「磁盘上被改过」：横幅给出覆盖 / 重载，不静默覆盖；点「用我的覆盖」才带新基线再存", async () => {
  const { daemonState } = await import("../state.ts");
  daemonState.value = { now: "", pid: 1, queue: 0, vaultRoot: "/v" };
  const { NotesPage } = await import("./NotesPage.tsx");
  const store = await import("./store.ts");
  const root = await mount(h(NotesPage, {}));
  await until(() => !!root.querySelector(".nt-doc input[data-task]"));
  // 深链 ?tab=notes&path=notes/a.md 打开了那篇
  expect(calls.some((c) => c.url === `/api/vault/file?path=${encodeURIComponent("/v/notes/a.md")}`)).toBe(true);
  expect(root.querySelector(".nt-path")?.textContent).toBe("notes/a.md");
  const box = root.querySelector(".nt-doc input[data-task]") as HTMLInputElement;
  expect(box).toBeTruthy();

  // 别处把这篇改了：磁盘版本变了，保存回 409
  disk.text = "# A\n- [ ] 第一件\n- 收割追加的一行\n"; disk.mtime = 200;
  saveReplies = [{ status: 409, body: { ok: false, code: "VAULT_CONFLICT", mtime: 200, msg: "这篇笔记在别处被改过，没有覆盖" } }];
  await act(async () => {
    box.checked = true;
    box.dispatchEvent(new Event("change", { bubbles: true }));
    await sleep(10);
  });
  expect(store.text.value).toBe("# A\n- [x] 第一件\n");
  expect(root.querySelector(".nt-status")?.textContent).toBe("未保存");
  await act(async () => {
    btn(root, "立即保存 ⌘S")!.click();
    await sleep(60);
  });
  expect(saves().length).toBe(1);
  expect(saves()[0].body).toEqual({ path: "/v/notes/a.md", content: "# A\n- [x] 第一件\n", baseMtime: 100 });
  const banner = root.querySelector(".nt-banner[role=alert]");
  expect(banner?.textContent).toContain("磁盘上被改过");
  expect(btn(root, "用我的覆盖")).toBeTruthy();
  expect(btn(root, "重载磁盘上的版本")).toBeTruthy();
  expect(root.querySelector(".nt-status")?.textContent).toBe("有冲突，没保存");

  // 冲突没解开：再改、再等过自动保存的时间，也绝不自己发覆盖保存
  await act(async () => { store.setText("# A\n- [x] 第一件\n再写一句\n"); await sleep(1500); });
  expect(saves().length).toBe(1);
  expect(btn(root, "立即保存 ⌘S")).toBeUndefined();

  // 人点「用我的覆盖」：基线挪到磁盘现在的版本（200）再存，不是不带基线的盲写
  saveReplies = [{ status: 200, body: { ok: true, msg: "已保存", mtime: 300 } }];
  await act(async () => { btn(root, "用我的覆盖")!.click(); await sleep(60); });
  expect(saves().length).toBe(2);
  expect(saves()[1].body).toEqual({ path: "/v/notes/a.md", content: "# A\n- [x] 第一件\n再写一句\n", baseMtime: 200 });
  expect(root.querySelector(".nt-banner[role=alert]")).toBeNull();
  expect(root.querySelector(".nt-status")?.textContent).toMatch(/^已保存 \d{2}:\d{2}$/);
  expect(btn(root, "立即保存 ⌘S")).toBeUndefined();
  render(null, root);
  store.resetNotes();
});

test("「重载磁盘上的版本」先要确认；确认后丢弃本页修改、读磁盘版本，期间不发保存", async () => {
  const { NotesPage } = await import("./NotesPage.tsx");
  const store = await import("./store.ts");
  disk.text = "# A\n原文\n"; disk.mtime = 400;
  const root = await mount(h(NotesPage, {}));
  await until(() => store.sel.value === "/v/notes/a.md");
  expect(store.sel.value).toBe("/v/notes/a.md");
  disk.text = "# A\n别处改过的版本\n"; disk.mtime = 500;
  saveReplies = [{ status: 409, body: { ok: false, code: "VAULT_CONFLICT", mtime: 500, msg: "这篇笔记在别处被改过，没有覆盖" } }];
  calls.length = 0;
  await act(async () => { store.setText("# A\n我的修改\n"); await store.saveNote(); await sleep(20); });
  expect(saves().length).toBe(1);
  await act(async () => { btn(root, "重载磁盘上的版本")!.click(); await sleep(10); });
  expect(root.querySelector(".nt-banner")?.textContent).toContain("丢弃你在这篇里的修改？");
  expect(store.text.value).toBe("# A\n我的修改\n");   // 只点了一下：还没丢
  await act(async () => { btn(root, "确认丢弃")!.click(); await sleep(60); });
  expect(store.text.value).toBe("# A\n别处改过的版本\n");
  expect(store.conflict.value).toBeNull();
  expect(saves().length).toBe(1);
  render(null, root);
  store.resetNotes();
});

test("兼容旧链接 ?tab=notes&item=<vault 绝对路径>：能打开该笔记并规范化地址为 path，越界路径拒绝", async () => {
  const router = await import("../router.ts");
  const { NotesPage } = await import("./NotesPage.tsx");
  const store = await import("./store.ts");
  const { toastNow } = await import("../state/toast.ts");
  disk.text = "# 本周目标\n- [ ] 目标一\n"; disk.mtime = 600;
  calls.length = 0;
  history.replaceState(null, "", "/next/?tab=notes&item=%2Fv%2Fwork%2Fmemory%2Fgoals.md");
  router.resetRouteForTests();
  const root = await mount(h(NotesPage, {}));
  await until(() => store.sel.value === "/v/work/memory/goals.md");
  expect(calls.some((c) => c.url === `/api/vault/file?path=${encodeURIComponent("/v/work/memory/goals.md")}`)).toBe(true);
  expect(location.search).toBe("?tab=notes&path=work%2Fmemory%2Fgoals.md");
  expect(router.route.value.item).toBeNull();

  // 越界路径必须拒掉，不发 /api/vault/file 请求
  calls.length = 0;
  await act(async () => {
    router.navigate({ tab: "notes", path: null, item: "/etc/passwd.md" });
    await sleep(30);
  });
  expect(calls.some((c) => c.url.startsWith("/api/vault/file"))).toBe(false);
  expect(toastNow.value?.text).toContain("地址里的笔记路径不对");
  render(null, root);
  store.resetNotes();
});

test("自动保存心智：空闲无灰按钮、编辑中露出「立即保存 ⌘S」、自动保存后显时间戳、已最新按 ⌘S 轻提示", async () => {
  const router = await import("../router.ts");
  const { NotesPage } = await import("./NotesPage.tsx");
  const store = await import("./store.ts");
  const { toastNow } = await import("../state/toast.ts");
  disk.text = "# 笔记\n初始内容\n"; disk.mtime = 700;
  calls.length = 0;
  history.replaceState(null, "", "/?tab=notes&path=notes%2Fa.md");
  router.resetRouteForTests();
  const root = await mount(h(NotesPage, {}));
  await until(() => store.sel.value === "/v/notes/a.md");

  // 刚打开：已保存，不摆常驻灰按钮；按 ⌘S 轻提示「已是最新」
  expect(root.querySelector(".nt-status")?.textContent).toBe("已保存");
  expect(btn(root, "立即保存 ⌘S")).toBeUndefined();
  await act(async () => {
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "s", metaKey: true, bubbles: true }));
    await sleep(10);
  });
  expect(saves().length).toBe(0);
  expect(toastNow.value?.text).toBe("已是最新");

  // 切到编辑态输入：状态变「未保存」并露出「立即保存 ⌘S」
  await act(async () => { btn(root, "编辑")!.click(); await sleep(10); });
  const ta = root.querySelector("textarea.nt-text") as HTMLTextAreaElement;
  expect(ta).toBeTruthy();
  saveReplies = [{ status: 200, body: { ok: true, msg: "已保存", mtime: 800 } }];
  await act(async () => {
    ta.value = "# 笔记\n自动保存的新内容\n";
    ta.dispatchEvent(new Event("input", { bubbles: true }));
    await sleep(10);
  });
  expect(root.querySelector(".nt-status")?.textContent).toBe("未保存");
  expect(root.querySelector(".nt-status")?.getAttribute("data-state")).toBe("dirty");
  expect(btn(root, "立即保存 ⌘S")).toBeTruthy();

  // 停手 1.2s 后自动保存：按钮收起、状态显「已自动保存 HH:mm」
  await act(async () => { await sleep(1350); });
  expect(saves().length).toBe(1);
  expect(btn(root, "立即保存 ⌘S")).toBeUndefined();
  expect(root.querySelector(".nt-status")?.textContent).toMatch(/^已自动保存 \d{2}:\d{2}$/);
  expect(root.querySelector(".nt-status")?.getAttribute("data-fresh")).toBe("true");

  // 再次编辑并手动点「立即保存 ⌘S」：显「已保存 HH:mm」
  saveReplies = [{ status: 200, body: { ok: true, msg: "已保存", mtime: 900 } }];
  await act(async () => {
    ta.value = "# 笔记\n手动保存的新内容\n";
    ta.dispatchEvent(new Event("input", { bubbles: true }));
    await sleep(10);
  });
  await act(async () => { btn(root, "立即保存 ⌘S")!.click(); await sleep(40); });
  expect(saves().length).toBe(2);
  expect(btn(root, "立即保存 ⌘S")).toBeUndefined();
  expect(root.querySelector(".nt-status")?.textContent).toMatch(/^已保存 \d{2}:\d{2}$/);

  // 保存失败：状态红字「保存失败」且保留「立即保存 ⌘S」供立刻重试
  saveReplies = [{ status: 500, body: { ok: false, msg: "服务重启中" } }];
  await act(async () => {
    ta.value = "# 笔记\n失败重试内容\n";
    ta.dispatchEvent(new Event("input", { bubbles: true }));
    await sleep(10);
  });
  await act(async () => { btn(root, "立即保存 ⌘S")!.click(); await sleep(40); });
  expect(root.querySelector(".nt-status")?.textContent).toBe("保存失败");
  expect(root.querySelector(".nt-status")?.getAttribute("data-state")).toBe("error");
  expect(btn(root, "立即保存 ⌘S")).toBeTruthy();

  store.setMode("view");
  render(null, root);
  store.resetNotes();
});
