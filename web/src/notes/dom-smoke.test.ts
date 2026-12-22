// 笔记 tab 冒烟（happy-dom）：深链打开一篇 → 阅读视图勾待办 → 保存回 409「磁盘上被改过」：
// 出横幅、自动保存停下、不会自己再发一次覆盖；点「用我的覆盖」才带磁盘现在的 mtime 当新基线再存；「重载」要先确认，确认后读磁盘版本。
// 跑法同 new/dom-smoke.test.ts：verify.sh 在 web/ 下单独一个进程跑（WEB_DOM_TEST_FILES）。
import { expect, test } from "bun:test";
import { jsonRes, useDomHarness } from "../../test/dom-harness.ts";

const disk: { text: string; mtime: number; readonly?: boolean; readonlyReason?: string; readmePath?: string } = { text: "# A\n- [ ] 第一件\n", mtime: 100 };
let saveReplies: { status: number; body: unknown }[] = [];

const { h, render, act, mount, until, sleep, btnByText: btn, calls } = useDomHarness({
  url: "http://127.0.0.1:4517/next/?tab=notes&path=notes%2Fa.md",
  routes: {
    "/api/vault/list": { root: "/v", dirs: ["notes"], files: [[0, "a", 1]] },
    "/api/vault/prefs": ({ body }: { body: unknown }) => ({ ok: true, recent: body ? [{ path: "/v/notes/a.md", at: "2026-11-04T00:00:00Z" }] : [], pinned: [] }),
    "/api/vault/file": () => ({ ok: true, ...disk }),
    "/api/vault/backlinks": { ok: true, hits: [], skipped: 0 },
    "/api/vault/save": () => {
      const r = saveReplies.shift() || { status: 500, body: { ok: false, msg: "没有预置回包" } };
      return jsonRes(r.body, r.status);
    },
  },
});

const saves = () => calls.filter((c) => c.url === "/api/vault/save");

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

test("系统托管的 status.md 在笔记页只读展示，隐藏编辑切换并提供跳转 README.md", async () => {
  const { daemonState } = await import("../state.ts");
  daemonState.value = { now: "", pid: 1, queue: 0, vaultRoot: "/v" };
  const { NotesPage } = await import("./NotesPage.tsx");
  const store = await import("./store.ts");
  disk.text = "# demo · 当前现状\n- 自动生成";
  disk.mtime = 999;
  disk.readonly = true;
  disk.readonlyReason = "status.md 由系统自动维护，请只读查看";
  disk.readmePath = "/v/projects/demo/README.md";
  store.setMode("edit");
  const root = await mount(h(NotesPage, {}));
  await until(() => !!root.querySelector('.nt-banner[data-kind="readonly"]'));
  expect(root.querySelector('.nt-banner[data-kind="readonly"]')?.textContent).toContain("status.md 由系统自动维护");
  expect(root.querySelector("textarea.nt-text")).toBeNull();
  expect(btn(root, "编辑")).toBeUndefined();
  expect(btn(root, "编辑项目说明 README.md")).toBeTruthy();
  // 只读状态下 setText 不会弄脏或触发保存
  calls.length = 0;
  await act(async () => { store.setText("attempt edit"); await sleep(30); });
  expect(saves().length).toBe(0);

  delete disk.readonly;
  delete disk.readonlyReason;
  delete disk.readmePath;
  render(null, root);
  store.resetNotes();
});

test("P1-11：编辑中的笔记转为只读（403 VAULT_READONLY）时绝不静默丢草稿，提供复制与二次确认丢弃", async () => {
  localStorage.clear();
  const { daemonState } = await import("../state.ts");
  daemonState.value = { now: "", pid: 1, queue: 0, vaultRoot: "/v" };
  const { NotesPage } = await import("./NotesPage.tsx");
  const store = await import("./store.ts");
  disk.text = "# status\n原内容";
  disk.mtime = 500;
  delete disk.readonly;
  store.setMode("edit");
  const root = await mount(h(NotesPage, {}));
  await until(() => !!root.querySelector("textarea.nt-text"));

  // 编辑草稿后，服务端返回 403 VAULT_READONLY
  saveReplies = [{ status: 403, body: { ok: false, code: "VAULT_READONLY", readonlyCode: "MANAGED_PROJECT_STATUS", msg: "只读", readmePath: "/v/projects/demo/README.md" } }];
  await act(async () => { store.setText("# status\n我的重要未保存改动"); await sleep(30); });
  let savedOk = true;
  await act(async () => { savedOk = await store.saveNote(); await sleep(30); });
  expect(savedOk).toBe(false);
  expect(store.readonlyDraft.value).toBe("# status\n我的重要未保存改动");
  expect(root.querySelector('.nt-banner[data-kind="readonly-draft"]')).toBeTruthy();
  expect(root.querySelector('button[data-act="copy-ro-draft"]')).toBeTruthy();

  // 显式点两次确认丢弃后草稿才清理
  await act(async () => { (root.querySelector('button[data-act="ask-discard-ro-draft"]') as HTMLElement).click(); await sleep(10); });
  await act(async () => { (root.querySelector('button[data-act="confirm-discard-ro-draft"]') as HTMLElement).click(); await sleep(10); });
  expect(store.readonlyDraft.value).toBeNull();
  expect(root.querySelector('.nt-banner[data-kind="readonly-draft"]')).toBeNull();

  store.setMode("view");
  render(null, root);
  store.resetNotes();
});
