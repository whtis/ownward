// 资料库 DOM 冒烟（happy-dom）：
// ① 分享、文件、笔记三类搜索独立，侧栏收起后保留搜索与选中状态；
// ② 分享列表筛选（权限 + 隐藏已过期）、详情三档权限实时切换、显示/隐藏/重置访问码、设为永久；
// ③ 来源溯源芯片跳回原会话、站内沙箱 iframe（严格不含 allow-same-origin）、纸墨二次确认删除。
import { expect, test } from "bun:test";
import { jsonRes, useDomHarness } from "../../test/dom-harness.ts";
import type { VaultSearch } from "../notes/types.ts";

const SHARE_1 = "ShareTokenOne1234567890";
const SHARE_2 = "ShareTokenTwo1234567890";
const NOTE_HITS: VaultSearch = {
  ok: true, total: 1, skipped: 0, truncated: false,
  hits: [{ path: "/v/notes/roadmap.md", dir: "notes", name: "roadmap", mtime: 1, matches: [{ line: 1, text: "竞品记录" }] }],
};
let shareDb: any[] = [];
let resetResponse: Promise<void> | undefined;
let noteSearchResponse: Promise<VaultSearch> | undefined;
let vaultTabsDb: string[] = ["notes", "shares", "files"];

function resetDb() {
  resetResponse = undefined;
  noteSearchResponse = undefined;
  vaultTabsDb = ["notes", "shares", "files"];
  try { localStorage.removeItem("ownward-library-tabs-v1"); } catch { /* ignore */ }
  shareDb = [
    {
      id: SHARE_1,
      token: SHARE_1,
      title: "Q4 竞品价格分析",
      summary: "含最新价格对比表",
      slug: "q4-pricing",
      visibility: "passcode",
      visibilityLabel: "凭码",
      url: `http://127.0.0.1:4517/share/code/${SHARE_1}#code=K7M9P2`,
      plainUrl: `http://127.0.0.1:4517/share/code/${SHARE_1}`,
      path: `/share/code/${SHARE_1}`,
      previewPath: `/share/code/${SHARE_1}?preview=1`,
      isDir: false,
      hasPasscode: true,
      passcode: "K7M9P2",
      passcodeVersion: 1,
      source: { taskId: "task-pricing-1", roleId: "owner-internal", roleName: "ownward Owner" },
      createdAt: "2026-12-08T09:00:00Z",
      updatedAt: "2026-12-08T09:30:00Z",
      expiresAt: "2027-01-07T09:00:00Z",
      expired: false,
      bytes: 14336,
      storageBytes: 24576,
      revision: 2,
      changeNote: "补齐暗色表格样式",
      revisions: [
        {
          revision: 1,
          archivedAt: "2026-12-08T09:30:00Z",
          createdAt: "2026-12-08T09:00:00Z",
          bytes: 10240,
          isDir: false,
          changeNote: "初版",
        },
      ],
    },
    {
      id: SHARE_2,
      token: SHARE_2,
      title: "历史过期简报",
      summary: "",
      slug: "old-brief",
      visibility: "link",
      visibilityLabel: "免登",
      url: `http://127.0.0.1:4517/share/link/${SHARE_2}`,
      path: `/share/link/${SHARE_2}`,
      previewPath: `/share/link/${SHARE_2}?preview=1`,
      isDir: false,
      hasPasscode: false,
      passcode: null,
      passcodeVersion: 0,
      source: null,
      createdAt: "2026-10-01T09:00:00Z",
      expiresAt: "2026-11-01T09:00:00Z",
      expired: true,
      bytes: 4096,
    },
  ];
}

const { win, h, render, act, mount, until, sleep, click, pressKey, inputValue, btnByText: findBtn, calls: requests, copied } = useDomHarness({
  url: "http://127.0.0.1:4517/library?tab=notes",
  clipboard: true,
  setup: () => { resetDb(); },
  fetch: ({ path: p, method, body }) => {
    if (p === "/api/library/files") return { ok: true, files: [
      { id: "test", name: "报告.zip", size: 42, createdAt: Date.now(), preview: "" },
      { id: "image", name: "报告.png", size: 84, createdAt: Date.now(), preview: "image/png" },
    ] };
    if (p === "/api/vault/list") return { root: "/v", dirs: ["notes"], files: [[0, "roadmap", 1]] };
    if (p === "/api/vault/file") return { ok: true, text: "# Roadmap", mtime: 100 };
    if (p === "/api/vault/backlinks") return { ok: true, hits: [], skipped: 0 };
    if (p === "/api/vault/prefs" && method === "POST" && body?.op === "tabs") {
      vaultTabsDb = Array.isArray(body.tabs) ? body.tabs : vaultTabsDb;
      return { ok: true, recent: [], pinned: [], tabs: vaultTabsDb };
    }
    if (p === "/api/vault/prefs") return { ok: true, recent: [], pinned: [], tabs: vaultTabsDb };
    if (p === "/api/vault/search") return noteSearchResponse ?? { ok: true, hits: [], total: 0, skipped: 0, truncated: false };
    if (p === "/api/shares" && method === "GET") {
      for (const row of shareDb) row.stateTag ??= "initial";
      return { ok: true, shares: shareDb };
    }
    if (p === "/api/shares/organize" && method === "POST") {
      const tags: Record<string, string> = {};
      for (const item of body.items) {
        const row = shareDb.find(x => x.token === item.id);
        if (!row || row.stateTag !== item.stateTag) return jsonRes({ ok: false, msg: "已变更" }, 409);
      }
      for (const item of body.items) {
        if (body.action === "delete") shareDb = shareDb.filter(x => x.token !== item.id);
        else {
          const row = shareDb.find(x => x.token === item.id);
          row.archived = body.action === "archive";
          tags[row.token] = row.stateTag = body.action;
        }
      }
      return { ok: true, count: body.items.length, tags };
    }
    if (p.startsWith("/api/shares/") && p.endsWith("/rollback") && method === "POST") {
      const id = decodeURIComponent(p.slice("/api/shares/".length, -"/rollback".length));
      const idx = shareDb.findIndex((x) => x.token === id);
      if (idx < 0) return jsonRes({ ok: false, msg: "分享不存在" }, 404);
      const cur = { ...shareDb[idx] };
      const targetRev = Number(body?.revision);
      const snap = (cur.revisions || []).find((r: any) => r.revision === targetRev);
      if (!snap) return jsonRes({ ok: false, msg: "未找到历史快照" }, 404);
      const nextRev = Math.max(cur.revision || 1, ...(cur.revisions || []).map((r: any) => r.revision)) + 1;
      const prevArchived = {
        revision: cur.revision || 1,
        archivedAt: "2026-12-08T10:00:00Z",
        createdAt: cur.updatedAt || cur.createdAt,
        bytes: cur.bytes,
        isDir: cur.isDir,
        changeNote: cur.changeNote,
      };
      cur.revisions = [prevArchived, ...(cur.revisions || []).filter((r: any) => r.revision !== targetRev)].slice(0, 3);
      cur.revision = nextRev;
      cur.restoredFromRevision = targetRev;
      cur.changeNote = `回滚至 v${targetRev}`;
      cur.bytes = snap.bytes;
      cur.updatedAt = "2026-12-08T10:00:00Z";
      shareDb[idx] = cur;
      return { ok: true, share: cur, rolledBackTo: targetRev, revision: nextRev };
    }
    if (p.startsWith("/api/shares/") && method === "PATCH") {
      const id = decodeURIComponent(p.slice("/api/shares/".length));
      const idx = shareDb.findIndex((x) => x.token === id);
      if (idx < 0) return jsonRes({ ok: false, msg: "分享不存在" }, 404);
      const cur = { ...shareDb[idx] };
      let generatedPasscode = false;
      if (body.title) cur.title = body.title;
      if (body.visibility) {
        cur.visibility = body.visibility;
        cur.visibilityLabel = body.visibility === "passcode" ? "凭码" : body.visibility === "link" ? "免登" : "私密";
        cur.path = `/share/${body.visibility === "passcode" ? "code" : body.visibility}/${cur.token}`;
        cur.plainUrl = `http://127.0.0.1:4517${cur.path}`;
        cur.previewPath = `${cur.path}?preview=1`;
        if (body.visibility === "passcode" && !cur.passcode) {
          cur.passcode = "N8Q4W5";
          cur.hasPasscode = true;
          cur.passcodeVersion++;
          generatedPasscode = true;
        }
        cur.url = cur.visibility === "passcode" && cur.passcode ? `${cur.plainUrl}#code=${cur.passcode}` : cur.plainUrl;
      }
      if (body.resetPasscode) {
        cur.passcode = "R5T9Y2";
        cur.hasPasscode = true;
        cur.passcodeVersion++;
        generatedPasscode = true;
        cur.plainUrl = `http://127.0.0.1:4517${cur.path}`;
        cur.url = cur.visibility === "passcode" ? `${cur.plainUrl}#code=${cur.passcode}` : cur.plainUrl;
      }
      if (body.permanent) {
        cur.expiresAt = null;
        cur.expired = false;
      } else if (typeof body.expiresDays === "number" && body.expiresDays > 0) {
        cur.expiresAt = new Date(Date.now() + body.expiresDays * 86_400_000).toISOString();
        cur.expired = false;
      } else if (typeof body.expiresAt === "string") {
        if (body.expiresAt < "2026-12-15") return jsonRes({ ok: false, msg: "到期时间不能早于当前时间" }, 400);
        cur.expiresAt = `${body.expiresAt}T15:59:59.999Z`;
        cur.expired = false;
      }
      shareDb[idx] = cur;
      const result = { ok: true, share: cur, ...(generatedPasscode ? { generatedPasscode: true } : {}) };
      return body.resetPasscode && resetResponse ? resetResponse.then(() => result) : result;
    }
    return { ok: true };
  },
});

test("三个列表收起后保留选中、筛选与内容实例，窄屏不受桌面偏好影响", async () => {
  resetDb();
  const { resetRouteForTests } = await import("../router.ts");
  const { daemonState } = await import("../state.ts");
  const { LibraryPage } = await import("./LibraryPage.tsx");
  const { resetFilesStore } = await import("./files-store.ts");
  const { resetSharesStore } = await import("./shares-store.ts");
  const notes = await import("../notes/store.ts");
  const panes = await import("../state/panes.ts");
  daemonState.value = { now: "", pid: 1, queue: 0, vaultRoot: "/v" };
  history.replaceState(null, "", "/library?tab=shares");
  resetRouteForTests();
  const root = await mount(h(LibraryPage, {}));
  const toggle = () => root.querySelector<HTMLButtonElement>('[aria-controls="lib-sidebar"]')!;
  const resize = (width: number) => act(() => {
    win.happyDOM.setViewport({ width, height: 800 });
    window.dispatchEvent(new Event("resize"));
  });
  const cycle = async (tab: string, list: string, content: string) => {
    const selection = root.querySelector("#lib-sidebar [aria-current=true]");
    const original = await until(() => root.querySelector(content));
    const scroller = root.querySelector<HTMLElement>(list)!;
    scroller.scrollTop = 85;
    const url = location.href;
    expect(selection).toBeTruthy();
    expect(toggle().getAttribute("aria-expanded")).toBe("true");
    await click(toggle());
    expect(root.querySelector(".lib-page")?.hasAttribute("data-nav-collapsed")).toBe(true);
    expect(root.querySelector("[data-split-pane]")).toBeNull();
    expect(toggle().getAttribute("aria-expanded")).toBe("false");
    expect(root.querySelector(content)).toBe(original);
    await click(toggle());
    expect(root.querySelector(".lib-page")?.hasAttribute("data-nav-collapsed")).toBe(false);
    expect(root.querySelector("[data-split-pane]")?.getAttribute("data-split-pane")).toBe(tab);
    expect(root.querySelector(list)?.scrollTop).toBe(85);
    expect(root.querySelector("#lib-sidebar [aria-current=true]")).toBe(selection);
    expect(root.querySelector(content)).toBe(original);
    expect(location.href).toBe(url);
  };
  try {
    await click(await until(() => root.querySelector(".lib-sh-row")));
    await inputValue(root.querySelector(".lib-sh-side .lib-search-in"), "竞品");
    await click(root.querySelector(".lib-check input"));
    await click(root.querySelector(".lib-sh-toggle"));
    await cycle("shares", ".lib-sh-list", ".lib-sh-iframe");
    expect(root.querySelector<HTMLInputElement>(".lib-sh-side .lib-search-in")?.value).toBe("竞品");
    expect(root.querySelector<HTMLInputElement>(".lib-check input")?.checked).toBe(true);
    expect(root.querySelector<HTMLElement>(".lib-sh-head")?.hidden).toBe(false);

    await click(toggle());
    await click(root.querySelector('[data-lib-tab="files"]'));
    expect(toggle().getAttribute("aria-expanded")).toBe("false");
    await click(toggle());
    await inputValue(root.querySelector(".lib-file-side .lib-search-in"), "报告");
    expect(toggle().getAttribute("aria-expanded")).toBe("true");
    expect(root.querySelector(".lib-file-preview")).toBeNull();
    await click(root.querySelectorAll(".lib-file-select")[1]);
    await cycle("files", ".lib-file-side", ".lib-file-preview img");
    expect(root.querySelector(".lib-file-main a")?.getAttribute("download")).toBe("报告.png");
    expect(root.querySelector<HTMLInputElement>(".lib-search-in")?.value).toBe("报告");

    await click(root.querySelector('[data-lib-tab="notes"]'));
    await click(await until(() => root.querySelector(".nt-row")));
    await click(findBtn(root, "编辑"));
    const editor = root.querySelector<HTMLTextAreaElement>(".nt-text")!;
    editor.setSelectionRange(2, 5);
    await cycle("notes", ".nt-tree", ".nt-text");
    expect([editor.selectionStart, editor.selectionEnd]).toEqual([2, 5]);
    await click(toggle());
    await resize(760);
    expect(toggle()).toBeNull();
    expect(root.querySelector(".lib-page")?.hasAttribute("data-nav-collapsed")).toBe(false);
    expect(root.querySelector("[data-split-pane]")).toBeNull();
    await resize(1024);
    expect(toggle().getAttribute("aria-expanded")).toBe("false");
    await click(root.querySelector('[data-lib-tab="files"]'));
    expect(root.querySelector(".lib-file-main a")?.getAttribute("download")).toBe("报告.png");
    expect(root.querySelector(".lib-file-preview")).toBeNull();
    await resize(390);
    expect(root.querySelectorAll(".lib-search-in")).toHaveLength(1);
    expect(root.querySelector<HTMLInputElement>(".lib-file-tools .lib-search-in")?.value).toBe("报告");
    await resize(1024);
    expect(root.querySelector<HTMLInputElement>(".lib-file-side .lib-search-in")?.value).toBe("报告");

    await click(root.querySelector('[data-lib-tab="shares"]'));
    const store = await import("./shares-store.ts");
    await act(() => {
      store.shares.value = [];
      store.sharesError.value = "加载失败";
    });
    expect(root.querySelector(".lib-page")?.hasAttribute("data-nav-collapsed")).toBe(false);
    await click(findBtn(root.querySelector(".lib-sh-side")!, "重试"));
    expect(toggle().getAttribute("aria-expanded")).toBe("false");
  } finally {
    render(null, root);
    panes.setLibraryNavCollapsed(false);
    notes.setMode("view");
    notes.resetNotes();
    resetFilesStore();
    resetSharesStore();
  }
});

test("分享默认读正文，展开管理和全屏保留同一预览，刷新才重载", async () => {
  resetDb();
  const router = await import("../router.ts");
  const { LibraryPage } = await import("./LibraryPage.tsx");
  const { resetSharesStore } = await import("./shares-store.ts");
  const { resetNotes } = await import("../notes/store.ts");
  history.replaceState(null, "", `/library?tab=shares&id=${SHARE_1}`);
  router.resetRouteForTests();

  const root = await mount(h(LibraryPage, {}));
  const frame = await until(() => root.querySelector("iframe.lib-sh-iframe"));
  const bar = root.querySelector(".lib-sh-preview-bar")!;
  const toggle = bar.querySelector<HTMLButtonElement>("[aria-controls]")!;
  const panel = root.querySelector<HTMLElement>("#" + toggle.getAttribute("aria-controls"))!;
  expect(panel.hidden).toBe(true);
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  expect(bar.querySelector(".lib-sh-title")?.textContent).toBe(shareDb[0].title);
  expect(toggle.textContent).toContain("凭码");
  expect(frame.getAttribute("referrerpolicy")).toBe("no-referrer");
  expect(frame.getAttribute("src")).not.toContain("#code=");
  expect(panel.querySelector(".lib-sh-summary")?.textContent).toBe(shareDb[0].summary);
  expect(panel.querySelector(".lib-sh-history")).toBeTruthy();
  expect(panel.querySelector(".lib-sh-controls")).toBeTruthy();

  await click(toggle);
  expect(toggle.getAttribute("aria-expanded")).toBe("true");
  expect(panel.hidden).toBe(false);
  await click(findBtn(panel, "显示"));
  await pressKey("Escape", window);
  expect(panel.hidden).toBe(true);
  expect(document.activeElement).toBe(toggle);
  await click(toggle);
  expect(panel.querySelector(".lib-code-val")?.textContent).toBe("••••••");
  await click(findBtn(bar, "全屏"));
  expect(panel.hidden).toBe(true);
  expect(root.querySelector(".lib-sh-detail.is-fullscreen")).toBeTruthy();
  expect(root.querySelector("iframe.lib-sh-iframe")).toBe(frame);
  await pressKey("Escape", window);
  expect(root.querySelector(".lib-sh-detail.is-fullscreen")).toBeNull();
  expect(root.querySelector("iframe.lib-sh-iframe")).toBe(frame);
  await click(bar.querySelector('[aria-label="刷新"]'));
  expect(root.querySelector("iframe.lib-sh-iframe")?.getAttribute("src")).toContain("_r=1");
  expect(root.querySelector("iframe.lib-sh-iframe")).not.toBe(frame);

  // 重置响应晚于收起、重开，直达链接应更新，但不得再显示明文。
  const pending = Promise.withResolvers<void>();
  resetResponse = pending.promise;
  await click(toggle);
  await click(findBtn(panel, "重置码"));
  await click(toggle);
  await click(toggle);
  pending.resolve();
  await until(() => bar.querySelector("a")?.href.endsWith("#code=R5T9Y2"));
  const { toastNow } = await import("../state/toast.ts");
  expect(toastNow.value?.text).not.toContain("R5T9Y2");
  expect(panel.querySelector(".lib-sh-url")?.getAttribute("title")).not.toContain("R5T9Y2");
  expect(panel.querySelector(".lib-code-val")?.textContent).toBe("••••••");

  render(null, root);
  resetSharesStore();
  resetNotes();
});

test("列表顶部按类别搜索，切换保留各自关键词，迟到的正文命中不串到分享，清空保留筛选", async () => {
  resetDb();
  requests.length = 0;
  const router = await import("../router.ts");
  const { daemonState } = await import("../state.ts");
  const { LibraryPage } = await import("./LibraryPage.tsx");
  const { resetFilesStore } = await import("./files-store.ts");
  const { resetSharesStore } = await import("./shares-store.ts");
  const { resetNotes, query, search: noteSearch } = await import("../notes/store.ts");

  daemonState.value = { now: "", pid: 1, queue: 0, vaultRoot: "/v" };
  history.replaceState(null, "", "/notes");
  router.resetRouteForTests();
  // /notes 路由归一化到 /library?tab=notes
  expect(location.pathname).toBe("/library");
  expect(location.search).toBe("?tab=notes");

  const root = await mount(h(LibraryPage, {}));
  await until(() => root.querySelectorAll(".lib-tabs button").length === 3 && root.querySelector('[data-lib-tab="shares"] .lib-tab-cnt')?.textContent === "2");

  const tab = (key: string) => click(root.querySelector(`[data-lib-tab="${key}"]`));
  const search = () => root.querySelector<HTMLInputElement>('input[type="search"]')!;
  const shareRows = () => [...root.querySelectorAll<HTMLElement>(".lib-sh-list .lib-sh-row")].map((row) => row.dataset.shareId);
  const fullTextRequests = () => requests.filter((r) => r.path === "/api/vault/search");
  expect(root.querySelectorAll('input[type="search"]')).toHaveLength(1);
  expect(root.querySelector(".nt-side > :first-child input")).toBe(search());
  expect(search().placeholder).toBe("搜索笔记…");
  await inputValue(search(), "R");
  expect(root.querySelector(".nt-tree .nt-name")?.textContent).toBe("roadmap");

  // 「竞品」同时命中分享标题和笔记正文。等请求发出后再切页，模拟响应晚到。
  const pending = Promise.withResolvers<VaultSearch>();
  noteSearchResponse = pending.promise;
  await inputValue(search(), "竞品");
  expect(root.querySelector(".nt-tree .nt-row")).toBeNull();
  expect(root.querySelector(".lib-cross-hit")).toBeNull();
  await until(() => fullTextRequests().length);
  expect(decodeURIComponent(fullTextRequests()[0]!.url)).toContain("q=竞品");
  await tab("shares");
  expect(location.search).toBe("?tab=shares");
  expect(search().closest(".lib-sh-side")).toBeTruthy();
  expect(search().placeholder).toBe("搜索分享…");
  expect(search().value).toBe("");
  expect(shareRows()).toEqual([SHARE_1, SHARE_2]);
  await inputValue(search(), "历史");
  pending.resolve(NOTE_HITS);
  await click(findBtn(root.querySelector(".lib-sh-pills")!, "凭码"));
  expect(shareRows()).toEqual([]);
  await click(findBtn(root.querySelector(".lib-sh-pills")!, "全部"));
  expect(shareRows()).toEqual([SHARE_2]);
  expect(root.querySelector(".nt-hit, .lib-cross-hit")).toBeNull();
  expect(query.value).toBe("竞品");
  expect(noteSearch.value).toBeNull();

  await tab("files");
  await until(() => !!root.querySelector('.lib-files a[download="报告.zip"]'));
  expect(location.search).toBe("?tab=files");
  expect(search().closest(".lib-files")).toBeTruthy();
  expect(search().placeholder).toBe("搜索文件名…");
  expect(search().value).toBe("");
  await inputValue(search(), "历史");
  expect(root.querySelector(".lib-file-item")).toBeNull();
  await inputValue(search(), "ZIP");
  expect(query.value).toBe("竞品");
  expect(root.querySelector(".lib-files a")?.getAttribute("href")).toBe("/api/library/files/test/download");
  expect(root.querySelectorAll('.lib-files input[type="file"]').length).toBe(3);
  await tab("shares");
  expect(search().value).toBe("历史");
  expect(shareRows()).toEqual([SHARE_2]);
  await click(root.querySelector(".lib-check input"));
  expect(shareRows()).toEqual([]);
  await click(root.querySelector('[aria-label="清空搜索"]'));
  expect(search().value).toBe("");
  expect(shareRows()).toEqual([SHARE_1]);
  await tab("files");
  expect(search().value).toBe("ZIP");
  await pressKey("Escape", search(), { isComposing: true });
  expect(search().value).toBe("ZIP");
  await pressKey("Escape", search());
  expect(search().value).toBe("");
  expect(fullTextRequests()).toHaveLength(1);
  expect(requests.some((r) => r.path === "/api/search")).toBe(false);

  await tab("notes");
  expect(search().value).toBe("竞品");
  const snip = await until(() => root.querySelector(".nt-tree .nt-snip"));
  expect(snip.textContent).toBe("竞品记录");
  await inputValue(search(), "另");
  expect(noteSearch.value).toBeNull();
  await pressKey("Enter", search());
  expect(requests.some((r) => r.path === "/api/vault/file")).toBe(false);
  await pressKey("Escape", search());
  expect(search().value).toBe("");
  expect(root.querySelector(".nt-tree .nt-dir")).toBeTruthy();

  render(null, root);
  resetFilesStore();
  resetSharesStore();
  resetNotes();
});

test("窄屏从分享详情切到笔记时，最近打开的笔记不抢走搜索列表，切回分享也能直接搜索", async () => {
  resetDb();
  const router = await import("../router.ts");
  const { daemonState } = await import("../state.ts");
  const { LibraryPage } = await import("./LibraryPage.tsx");
  const { resetFilesStore } = await import("./files-store.ts");
  const { resetSharesStore } = await import("./shares-store.ts");
  const notes = await import("../notes/store.ts");
  const width = window.innerWidth, height = window.innerHeight;
  win.happyDOM.setViewport({ width: 390, height: 844 });
  daemonState.value = { now: "", pid: 1, queue: 0, vaultRoot: "/v" };
  history.replaceState(null, "", "/library?tab=shares&id=" + SHARE_1);
  router.resetRouteForTests();
  const root = await mount(h(LibraryPage, {}));
  try {
    await until(() => root.querySelector('.lib-shares[data-mobile-view="detail"]'));
    notes.prefs.value = { recent: [{ path: "/v/notes/roadmap.md", at: "2026-12-08T09:00:00Z" }], pinned: [] };
    requests.length = 0;
    await click(root.querySelector('[data-lib-tab="notes"]'));
    expect(root.querySelector(".lib-notes-pane")?.getAttribute("data-mobile-view")).toBe("list");
    expect(requests.some((r) => r.path === "/api/vault/file")).toBe(false);
    await click(root.querySelector('[data-lib-tab="shares"]'));
    expect(root.querySelector(".lib-shares")?.getAttribute("data-mobile-view")).toBe("list");
  } finally {
    render(null, root);
    win.happyDOM.setViewport({ width, height });
    resetFilesStore();
    resetSharesStore();
    notes.resetNotes();
  }
});

test("分类搜索框内 ⌘K 仍跨笔记和分享搜索，关闭后保留左栏搜索", async () => {
  resetDb();
  const router = await import("../router.ts");
  const { LibraryPage } = await import("./LibraryPage.tsx");
  const { bindPaletteHotkey, paletteOpen } = await import("../palette/hotkey.ts");
  const { Palette } = await import("../palette/Palette.tsx");
  const { resetFilesStore } = await import("./files-store.ts");
  const { resetSharesStore } = await import("./shares-store.ts");
  const { resetNotes } = await import("../notes/store.ts");
  history.replaceState(null, "", "/library?tab=shares");
  router.resetRouteForTests();
  bindPaletteHotkey();
  noteSearchResponse = Promise.resolve(NOTE_HITS);
  const LibraryWithPalette = () => h("div", {}, h(LibraryPage, {}), paletteOpen.value && h(Palette, {}));
  const root = await mount(h(LibraryWithPalette, {}));
  const localInput = await until(() => root.querySelector<HTMLInputElement>('input[type="search"]'));
  await inputValue(localInput, "历史");
  await pressKey("k", localInput, { metaKey: true });
  const paletteInput = await until(() => root.querySelector(".nx-pal-input"));
  await inputValue(paletteInput, "竞品");
  await until(() => root.querySelector('.nx-pal-item[data-group="note"]'));
  expect(root.querySelector('.nx-pal-item[data-group="share"]')?.textContent).toContain("竞品价格");
  await pressKey("Escape", paletteInput);
  expect(root.querySelector(".nx-pal")).toBeNull();
  expect(localInput.value).toBe("历史");
  expect(root.querySelectorAll(".lib-sh-row")).toHaveLength(1);
  expect(root.querySelector(".lib-sh-row")?.getAttribute("data-share-id")).toBe(SHARE_2);
  render(null, root);
  resetFilesStore();
  resetSharesStore();
  resetNotes();
});

test("分享权限/访问码/永久/溯源/沙箱预览与删除确认", async () => {
  resetDb();
  requests.length = 0;
  const router = await import("../router.ts");
  const { daemonState } = await import("../state.ts");
  const { LibraryPage } = await import("./LibraryPage.tsx");
  const { resetSharesStore } = await import("./shares-store.ts");
  const { resetNotes } = await import("../notes/store.ts");

  daemonState.value = { now: "", pid: 1, queue: 0, vaultRoot: "/v" };
  history.replaceState(null, "", "/library?tab=shares");
  router.resetRouteForTests();
  const root = await mount(h(LibraryPage, {}));
  await until(() => root.querySelectorAll(".lib-sh-row").length === 2);

  // 1. 勾选「隐藏已过期」只剩 1 条
  const hideExp = root.querySelector(".lib-check input") as HTMLInputElement;
  await act(async () => { hideExp.checked = true; hideExp.dispatchEvent(new Event("change", { bubbles: true })); await sleep(20); });
  expect(root.querySelectorAll(".lib-sh-row").length).toBe(1);

  // 2. 详情区：显示访问码、带码直达复制与纯链复制、重置码、直接修改有效期（缩短/指定日期/永久）、沙箱 iframe 无 allow-same-origin
  await click(root.querySelector(".lib-sh-toggle"));
  copied.length = 0;
  expect(root.querySelector(".lib-code-val")?.textContent).toBe("••••••");
  const openExtLink = root.querySelector('a[data-open-ext="true"]') as HTMLAnchorElement;
  expect(openExtLink?.getAttribute("href")).toBe(`http://127.0.0.1:4517/share/code/${SHARE_1}#code=K7M9P2`);

  await act(async () => { findBtn(root, "复制链接和访问码")!.click(); await sleep(20); });
  expect(copied.at(-1)).toContain(`/share/code/${SHARE_1}#code=K7M9P2`);
  expect(copied.at(-1)).toContain("K7M9P2");

  await act(async () => { (root.querySelector('[data-copy-direct="true"]') as HTMLButtonElement).click(); await sleep(20); });
  expect(copied.at(-1)).toBe(`http://127.0.0.1:4517/share/code/${SHARE_1}#code=K7M9P2`);

  await act(async () => { (root.querySelector('[data-copy-plain="true"]') as HTMLButtonElement).click(); await sleep(20); });
  expect(copied.at(-1)).toBe(`http://127.0.0.1:4517/share/code/${SHARE_1}`);

  await act(async () => { findBtn(root, "显示")!.click(); await sleep(20); });
  expect(root.querySelector(".lib-code-val")?.textContent).toBe("K7M9P2");

  await act(async () => { findBtn(root, "重置码")!.click(); await sleep(40); });
  expect(root.querySelector(".lib-code-val")?.textContent).toBe("R5T9Y2");
  expect((root.querySelector('a[data-open-ext="true"]') as HTMLAnchorElement)?.getAttribute("href"))
    .toBe(`http://127.0.0.1:4517/share/code/${SHARE_1}#code=R5T9Y2`);

  // 直接缩短有效期为 1 天（PATCH expiresDays=1，而非 extendDays）
  await act(async () => { (root.querySelector('[data-exp-days="1"]') as HTMLButtonElement).click(); await sleep(40); });
  expect(requests.some((r) => r.method === "PATCH" && r.body?.expiresDays === 1)).toBe(true);

  // 指定具体到期日期：先测非法过去日期被前端拦截、再测未来日期生效
  await act(async () => { (root.querySelector('[data-exp-custom="true"]') as HTMLButtonElement).click(); await sleep(20); });
  const dateIn = root.querySelector(".lib-exp-date-in") as HTMLInputElement;
  expect(dateIn).toBeTruthy();
  const patchCountBeforePast = requests.filter((r) => r.method === "PATCH").length;
  await act(async () => {
    dateIn.value = "2020-01-01";
    dateIn.dispatchEvent(new Event("input", { bubbles: true }));
    await sleep(20);
  });
  await act(async () => {
    (root.querySelector(".lib-exp-form button[type='submit']") as HTMLButtonElement).click();
    await sleep(30);
  });
  expect(requests.filter((r) => r.method === "PATCH").length).toBe(patchCountBeforePast);

  await act(async () => {
    dateIn.value = "2027-02-20";
    dateIn.dispatchEvent(new Event("input", { bubbles: true }));
    await sleep(20);
  });
  await act(async () => {
    (root.querySelector(".lib-exp-form button[type='submit']") as HTMLButtonElement).click();
    await sleep(40);
  });
  expect(requests.some((r) => r.method === "PATCH" && r.body?.expiresAt === "2027-02-20")).toBe(true);
  expect(root.querySelector(".lib-validity")?.textContent).toContain("2027-02-20");

  // 切为永久有效，再切回 7 天（双向切换）
  await act(async () => { (root.querySelector('[data-exp-permanent="true"]') as HTMLButtonElement).click(); await sleep(40); });
  expect(requests.some((r) => r.method === "PATCH" && r.body?.permanent === true)).toBe(true);
  expect(root.querySelector(".lib-validity")?.textContent).toContain("永久");

  await act(async () => { (root.querySelector('[data-exp-days="7"]') as HTMLButtonElement).click(); await sleep(40); });
  expect(requests.some((r) => r.method === "PATCH" && r.body?.expiresDays === 7)).toBe(true);

  // 取消「隐藏已过期」并选中已过期分享 SHARE_2，点击「设为 7 天」复活恢复预览
  await act(async () => { hideExp.checked = false; hideExp.dispatchEvent(new Event("change", { bubbles: true })); await sleep(20); });
  await act(async () => { (root.querySelector(`[data-share-id="${SHARE_2}"]`) as HTMLButtonElement).click(); await sleep(30); });
  expect(root.querySelector(".lib-sh-expired-box")).toBeTruthy();
  expect(root.querySelector(".lib-sh-toggle")?.getAttribute("aria-expanded")).toBe("false");
  expect(root.querySelector(".lib-sh-toggle")?.textContent).toContain("免登");
  expect(root.querySelector("iframe.lib-sh-iframe")).toBeNull();
  await act(async () => { findBtn(root, "设为 7 天")!.click(); await sleep(40); });
  expect(root.querySelector(".lib-sh-expired-box")).toBeNull();
  expect(root.querySelector("iframe.lib-sh-iframe")).toBeTruthy();
  // 切回 SHARE_1 继续验证沙箱与权限切换
  await act(async () => { (root.querySelector(`[data-share-id="${SHARE_1}"]`) as HTMLButtonElement).click(); await sleep(30); });

  const iframe = root.querySelector("iframe.lib-sh-iframe") as HTMLIFrameElement;
  expect(iframe).toBeTruthy();
  expect(iframe.getAttribute("sandbox")).toBe("allow-scripts allow-popups allow-downloads allow-modals");
  expect(iframe.getAttribute("sandbox")).not.toContain("allow-same-origin");
  expect(iframe.getAttribute("src")).toContain(`/share/code/${SHARE_1}?preview=1`);

  // 3. 三档权限实时切换为「私密」
  await click(root.querySelector(".lib-sh-toggle"));
  const privBtn = [...root.querySelectorAll(".lib-vis-seg button")].find((b) => b.textContent?.includes("私密")) as HTMLButtonElement;
  await act(async () => { privBtn.click(); await sleep(40); });
  expect(requests.some((r) => r.method === "PATCH" && r.body?.visibility === "private")).toBe(true);
  expect(root.querySelector(".lib-code-val")).toBeNull();
  expect(root.querySelector(".lib-sh-toggle")?.textContent).toContain("私密");
  expect(root.querySelectorAll('.lib-sh-detail a[target="_blank"]')).toHaveLength(1);
  expect(root.querySelector('.lib-sh-preview-bar a[data-open-ext]')?.getAttribute("href"))
    .toBe(`http://127.0.0.1:4517/share/private/${SHARE_1}`);

  // 预览换页后，只有当前框架、真实激活期内的本站私密分享消息可以打开新标签。
  const current = root.querySelector<HTMLIFrameElement>("iframe.lib-sh-iframe")!;
  // happy-dom 不加载沙箱页，用独立的对象模拟浏览器为该框架提供的 WindowProxy。
  if (!current.contentWindow) Object.defineProperty(current, "contentWindow", { value: {}, configurable: true });
  const oldOpen = window.open;
  const calls: unknown[][] = [];
  const activation = { isActive: false };
  const oldActivation = Object.getOwnPropertyDescriptor(navigator, "userActivation");
  const dest = `/share/private/${SHARE_2}#team=test`;
  const send = (source: Window | null, path: string, origin = "null") => {
    window.dispatchEvent(new window.MessageEvent("message", {source, origin, data:{type:"ownward:open-private-share", path}}));
  };
  try {
    window.open = (...args) => { calls.push(args); return null; };
    Object.defineProperty(navigator, "userActivation", { value: activation, configurable: true });
    send(current.contentWindow, dest);
    activation.isActive = true;
    send(iframe.contentWindow, dest);
    send(current.contentWindow, dest, location.origin);
    send(current.contentWindow, "/api/state");
    send(current.contentWindow, "https://other.example" + dest);
    expect(calls).toHaveLength(0);
    send(current.contentWindow, dest);
    expect(calls).toEqual([[dest, "_blank", "noopener,noreferrer"]]);
  } finally {
    window.open = oldOpen;
    if (oldActivation) Object.defineProperty(navigator, "userActivation", oldActivation);
    else Reflect.deleteProperty(navigator, "userActivation");
  }

  // 4. 来源溯源芯片跳回原任务会话
  const srcChip = root.querySelector(".lib-src-chip") as HTMLButtonElement;
  expect(srcChip?.textContent).toContain("ownward Owner");
  await act(async () => { srcChip.click(); await sleep(20); });
  expect(router.route.value).toMatchObject({ tab: "work", item: "task-pricing-1" });
  expect(location.pathname).toBe("/");

  // 返回分享详情并触发纸墨二次确认删除弹窗
  await act(async () => {
    router.navigate({ tab: "notes", libraryTab: "shares", shareId: SHARE_1 });
    await sleep(40);
  });
  expect(location.pathname).toBe("/library");
  expect(location.search).toBe(`?tab=shares&id=${SHARE_1}`);

  const delBtn = root.querySelector(".lib-sh-del-btn") as HTMLButtonElement;
  await act(async () => { delBtn.click(); await sleep(20); });
  const dialog = root.querySelector("dialog.lib-confirm-dialog") as HTMLDialogElement;
  expect(dialog?.textContent).toContain("确认彻底删除「Q4 竞品价格分析」");
  await act(async () => { findBtn(dialog, "确认删除")!.click(); await sleep(40); });
  expect(requests.find(r => r.path === "/api/shares/organize")?.body).toEqual({ action: "delete", items: [{ id: SHARE_1, stateTag: "initial" }] });

  render(null, root);
  resetSharesStore();
  resetNotes();
});

test("行尾菜单不打开预览，归档、刷新、搜索、恢复和取消删除均只作用于点击行", async () => {
  resetDb();
  requests.length = 0;
  const router = await import("../router.ts");
  const { LibraryPage } = await import("./LibraryPage.tsx");
  const store = await import("./shares-store.ts");
  store.resetSharesStore();
  history.replaceState(null, "", "/library?tab=shares");
  router.resetRouteForTests();
  const root = await mount(h(LibraryPage, {}));
  const rows = () => [...root.querySelectorAll<HTMLElement>(".lib-sh-row")].map(x => x.dataset.shareId);
  const more = () => click(root.querySelector(`[data-share-id="${SHARE_2}"] + .lib-sh-more button`));
  const action = (key: string) => click(root.querySelector(`.lib-sh-more [data-key="${key}"]`));
  const archiveList = () => click(root.querySelector("[data-share-archive]"));
  await until(() => rows().length === 2);
  await more();
  expect(root.querySelector(".lib-sh-title")?.textContent).toBe(shareDb[0].title);
  await action("delete");
  const dialog = root.querySelector("#lib-del-title")!.closest("dialog")!;
  expect(dialog.textContent).toContain(shareDb[1].title);
  await click(findBtn(dialog, "取消"));
  expect(requests.some(r => r.path === "/api/shares/organize")).toBe(false);
  await more();
  await action("archive");
  expect(rows()).toEqual([SHARE_1]);
  await click(root.querySelector(".lib-sh-refresh"));
  expect(rows()).toEqual([SHARE_1]);
  await archiveList();
  expect(rows()).toEqual([SHARE_2]);
  await inputValue(root.querySelector("input[type=search]")!, "历史");
  await more();
  await action("restore");
  expect(rows()).toEqual([]);
  await archiveList();
  expect(rows()).toEqual([SHARE_2]);
  expect(shareDb[1].expired).toBe(true);
  render(null, root);
  store.resetSharesStore();
});

test("批量全选只选当前筛选，过滤变化清空，支持跨来源、逐行取消和过期项恢复", async () => {
  resetDb();
  requests.length = 0;
  const extra = "AnotherShareToken123456";
  shareDb.push({ ...shareDb[0], token: extra, id: extra, title: "另一个报告", summary: "" });
  const router = await import("../router.ts");
  const { LibraryPage } = await import("./LibraryPage.tsx");
  const store = await import("./shares-store.ts");
  store.resetSharesStore();
  history.replaceState(null, "", "/library?tab=shares");
  router.resetRouteForTests();
  const root = await mount(h(LibraryPage, {}));
  const batch = () => click(root.querySelector("[data-share-batch]"));
  const pick = () => click(root.querySelector(".lib-sh-batch input"));
  const button = (name: string) => click(findBtn(root.querySelector(".lib-sh-batch")!, name));
  const checked = () => [...root.querySelectorAll<HTMLInputElement>("[data-pick]:checked")].map(x => x.dataset.pick);
  const writes = () => requests.filter(r => r.path === "/api/shares/organize");
  const search = await until(() => root.querySelector<HTMLInputElement>("input[type=search]"));
  await until(() => root.querySelectorAll(".lib-sh-row").length === 3);
  await batch();
  expect(checked()).toEqual([]);
  await pick();
  expect(checked()).toHaveLength(3);
  await inputValue(search, "竞品");
  expect(checked()).toEqual([]);
  expect(root.querySelector(".lib-dup-chip")).toBeNull();
  await batch();
  await pick();
  expect(checked()).toEqual([SHARE_1]);
  await button("删除");
  const dialog = root.querySelector("#lib-del-title")!.closest("dialog")!;
  expect(dialog.textContent).not.toContain("另一个报告");
  await click(findBtn(dialog, "取消"));
  expect(writes()).toHaveLength(0);
  await click(root.querySelector('[aria-label="清空搜索"]'));
  await batch();
  await pick();
  await click(root.querySelector(`[data-pick="${extra}"]`));
  expect(checked().sort()).toEqual([SHARE_1, SHARE_2]);
  await button("归档");
  expect(writes().at(-1)?.body.items.map((x: any) => x.id).sort()).toEqual([SHARE_1, SHARE_2]);
  await click(root.querySelector("[data-share-archive]"));
  await batch();
  await pick();
  await button("恢复");
  expect(shareDb.some(x => x.archived)).toBe(false);
  await click(root.querySelector("[data-share-archive]"));
  await batch();
  await pick();
  await click(root.querySelector(`[data-pick="${extra}"]`));
  await button("删除");
  expect(dialog.querySelectorAll("li")).toHaveLength(2);
  expect(dialog.textContent).not.toContain("另一个报告");
  await click(findBtn(dialog, "永久删除 2 份"));
  expect(shareDb.map(x => x.id)).toEqual([extra]);
  render(null, root);
  store.resetSharesStore();
});

test("已归档深链等待新列表，分组缩小后不保留离开当前视图的选择", async () => {
  resetDb();
  const router = await import("../router.ts");
  const { LibraryPage } = await import("./LibraryPage.tsx");
  const store = await import("./shares-store.ts");
  store.resetSharesStore();
  await store.loadShares();
  const first = "AnotherShareToken123456";
  const second = "AnotherShareToken123457";
  shareDb[1].source = { taskId: "task-2" };
  shareDb.push({ ...shareDb[0], id: first, token: first, title: "第一组同源" },
    { ...shareDb[1], id: second, token: second, title: "第二组同源" },
    { ...shareDb[0], id: "ArchivedShareToken12345", token: "ArchivedShareToken12345", archived: true, title: "归档深链" });
  history.replaceState(null, "", "/library?tab=shares&id=ArchivedShareToken12345");
  router.resetRouteForTests();
  const root = await mount(h(LibraryPage, {}));
  await until(() => root.querySelector(".lib-sh-title")?.textContent === "归档深链");
  expect(root.querySelectorAll(".lib-sh-row")).toHaveLength(1);
  await click(root.querySelector("[data-share-archive]"));
  await click(root.querySelector("[data-dup-toggle]"));
  expect(root.querySelectorAll(".lib-dup-group")).toHaveLength(2);
  await click(root.querySelector("[data-share-batch]"));
  await click(root.querySelector(`[data-pick="${SHARE_1}"]`));
  shareDb = shareDb.filter(row => row.token !== first);
  await act(async () => { await store.loadShares(); });
  await until(() => root.querySelectorAll(".lib-dup-group").length === 1);
  expect(root.querySelector(".lib-sh-batch")).toBeNull();
  await click(root.querySelector("[data-share-batch]"));
  await click(root.querySelector(".lib-sh-batch input"));
  expect([...root.querySelectorAll<HTMLInputElement>("[data-pick]:checked")].map(x => x.dataset.pick).sort()).toEqual([second, SHARE_2]);
  await pressKey("Escape");
  expect(root.querySelector(".lib-sh-batch")).toBeNull();
  render(null, root);
  store.resetSharesStore();
});

test("版本展示、历史快照一键回滚与同来源重复分组快捷清理", async () => {
  resetDb();
  const DUP_1 = "ShareDupOldOne1234567890";
  const DUP_2 = "ShareDupOldTwo1234567890";
  shareDb.push(
    {
      id: DUP_1,
      token: DUP_1,
      title: "Q4 竞品价格分析（草稿 1）",
      summary: "",
      slug: "q4-pricing-1",
      visibility: "passcode",
      visibilityLabel: "凭码",
      url: `http://127.0.0.1:4517/share/code/${DUP_1}`,
      path: `/share/code/${DUP_1}`,
      previewPath: `/share/code/${DUP_1}?preview=1`,
      isDir: false,
      hasPasscode: true,
      passcode: "A2B3C4",
      passcodeVersion: 1,
      source: { taskId: "task-pricing-1", roleId: "owner-internal", roleName: "ownward Owner" },
      createdAt: "2026-12-08T08:00:00Z",
      expiresAt: "2027-01-07T08:00:00Z",
      expired: false,
      bytes: 5120,
      storageBytes: 5120,
      revision: 1,
      revisions: [],
    },
    {
      id: DUP_2,
      token: DUP_2,
      title: "Q4 竞品价格分析（草稿 2）",
      summary: "",
      slug: "q4-pricing-2",
      visibility: "passcode",
      visibilityLabel: "凭码",
      url: `http://127.0.0.1:4517/share/code/${DUP_2}`,
      path: `/share/code/${DUP_2}`,
      previewPath: `/share/code/${DUP_2}?preview=1`,
      isDir: false,
      hasPasscode: true,
      passcode: "D5E6F7",
      passcodeVersion: 1,
      source: { taskId: "task-pricing-1", roleId: "owner-internal", roleName: "ownward Owner" },
      createdAt: "2026-12-08T08:30:00Z",
      expiresAt: "2027-01-07T08:30:00Z",
      expired: false,
      bytes: 6144,
      storageBytes: 6144,
      revision: 1,
      revisions: [],
    },
  );
  requests.length = 0;

  const router = await import("../router.ts");
  const { daemonState } = await import("../state.ts");
  const { LibraryPage } = await import("./LibraryPage.tsx");
  const { resetSharesStore } = await import("./shares-store.ts");
  const { resetNotes } = await import("../notes/store.ts");

  daemonState.value = { now: "", pid: 1, queue: 0, vaultRoot: "/v" };
  history.replaceState(null, "", `/library?tab=shares&id=${SHARE_1}`);
  router.resetRouteForTests();

  const root = await mount(h(LibraryPage, {}));
  await until(() => root.querySelector(".lib-ver-chip")?.textContent === "v2");

  await click(root.querySelector(".lib-sh-toggle"));
  // 1. 展示当前版本号 v2、历史版本 v1 与回滚入口，确认回滚后切到 v3 并刷新预览 iframe
  expect(root.querySelector(".lib-ver-chip")?.textContent).toBe("v2");
  expect(root.querySelector(".lib-sh-updated")).toBeTruthy();
  const rbBtn = root.querySelector('[data-rollback-rev="1"]') as HTMLButtonElement;
  expect(rbBtn).toBeTruthy();
  await act(async () => { rbBtn.click(); await sleep(20); });
  const rbDialog = root.querySelector("dialog.lib-rollback-dialog") as HTMLDialogElement;
  expect(rbDialog?.textContent).toContain("回滚至 v1");
  await act(async () => { findBtn(rbDialog, "确认回滚")!.click(); await sleep(40); });

  expect(requests.some((r) => r.method === "POST" && r.url === `/api/shares/${SHARE_1}/rollback` && r.body?.revision === 1)).toBe(true);
  expect(root.querySelector(".lib-ver-chip")?.textContent).toBe("v3");
  expect(root.querySelector('[data-snapshot-rev="2"]')).toBeTruthy();
  const iframeAfterRb = root.querySelector("iframe.lib-sh-iframe") as HTMLIFrameElement;
  expect(iframeAfterRb.getAttribute("src")).toContain("_rev=3");

  // 同源未必是同一份内容。只提供一个来源筛选入口，默认零勾选。
  expect(root.querySelector(".lib-dup-banner")).toBeNull();
  expect(root.querySelector(".lib-dup-pill")?.textContent).toContain("同来源 1");
  const dupToggle = root.querySelector('[data-dup-toggle="true"]') as HTMLButtonElement;
  expect(dupToggle).toBeTruthy();
  await act(async () => { dupToggle.click(); await sleep(20); });
  expect(root.querySelector('[data-dup-group="task:task-pricing-1"]')).toBeTruthy();

  await click(root.querySelector(".lib-dup-head-toggle"));
  expect(root.querySelector(".lib-dup-items")).toBeNull();
  const cleanBtn = root.querySelector('[data-cleanup-group="task:task-pricing-1"]') as HTMLButtonElement;
  await act(async () => { cleanBtn.click(); await sleep(20); });
  expect(root.querySelector(".lib-dup-items")).toBeTruthy();
  const cleanDialog = root.querySelector("dialog.lib-cleanup-dialog") as HTMLDialogElement;
  expect(cleanDialog).toBeTruthy();

  const latestCb = cleanDialog.querySelector(`[data-cleanup-token="${SHARE_1}"]`) as HTMLInputElement;
  const dup1Cb = cleanDialog.querySelector(`[data-cleanup-token="${DUP_1}"]`) as HTMLInputElement;
  const dup2Cb = cleanDialog.querySelector(`[data-cleanup-token="${DUP_2}"]`) as HTMLInputElement;
  expect(latestCb.checked).toBe(false);
  expect(dup1Cb.checked).toBe(false);
  expect(dup2Cb.checked).toBe(false);

  await click(dup1Cb);
  expect(dup2Cb.checked).toBe(false);

  const confirmClean = [...cleanDialog.querySelectorAll("button")].find((b) => b.textContent?.includes("确认清理 (1)")) as HTMLButtonElement;
  expect(confirmClean).toBeTruthy();
  await act(async () => { confirmClean.click(); await sleep(40); });

  const batchReq = requests.find((r) => r.method === "POST" && r.url === "/api/shares/organize");
  expect(batchReq?.body).toEqual({ action: "delete", items: [{ id: DUP_1, stateTag: "initial" }] });
  // DUP_1 被删，SHARE_1 与未勾选的 DUP_2 完好保留
  expect(root.querySelector(`[data-share-id="${DUP_1}"]`)).toBeNull();
  expect(root.querySelector(`[data-share-id="${DUP_2}"]`)).toBeTruthy();
  expect(root.querySelector(`[data-share-id="${SHARE_1}"]`)).toBeTruthy();

  render(null, root);
  resetSharesStore();
  resetNotes();
});

test("资料库页签顺序自定义：菜单排序、拖拽交换、恢复默认与裸 /library 默认首项联动", async () => {
  resetDb();
  requests.length = 0;
  const g = globalThis as any;
  const PointerEvt = g.PointerEvent || g.MouseEvent;
  const router = await import("../router.ts");
  const { daemonState } = await import("../state.ts");
  const { LibraryPage } = await import("./LibraryPage.tsx");
  const { resetFilesStore } = await import("./files-store.ts");
  const { resetSharesStore } = await import("./shares-store.ts");
  const { resetNotes } = await import("../notes/store.ts");

  resetNotes();
  resetFilesStore();
  daemonState.value = { now: "", pid: 1, queue: 0, vaultRoot: "/v" };
  history.replaceState(null, "", "/library?tab=notes");
  router.resetRouteForTests();

  const root = await mount(h(LibraryPage, {}));
  const readOrder = () => [...root.querySelectorAll<HTMLElement>(".lib-tabs button[data-lib-tab]")].map((b) => b.dataset.libTab);
  await until(() => readOrder().length === 3);
  expect(readOrder()).toEqual(["notes", "shares", "files"]);

  // 1. 打开自定义顺序弹层，将「文件」连续前移至首位
  await act(async () => {
    (root.querySelector('[data-lib-order-btn="true"]') as HTMLButtonElement).click();
    await sleep(20);
  });
  expect(root.querySelector(".lib-order-pop")).toBeTruthy();
  await act(async () => {
    (root.querySelector('[data-order-move="files:-1"]') as HTMLButtonElement).click();
    await sleep(30);
  });
  expect(readOrder()).toEqual(["notes", "files", "shares"]);
  await act(async () => {
    (root.querySelector('[data-order-move="files:-1"]') as HTMLButtonElement).click();
    await sleep(30);
  });
  expect(readOrder()).toEqual(["files", "notes", "shares"]);
  expect(root.querySelector('[data-order-item="files"] .lib-order-def')?.textContent).toBe("默认");
  expect(localStorage.getItem("ownward-library-tabs-v1")).toBe('["files","notes","shares"]');
  expect(requests.some((r) => r.method === "POST" && r.url === "/api/vault/prefs" && JSON.stringify(r.body) === JSON.stringify({ op: "tabs", tabs: ["files", "notes", "shares"] }))).toBe(true);

  // 2. 指针拖拽页签：将第 3 位的「分享」拖到第 2 位（不误触发切换当前页签）
  const stubRects = () => {
    const btns = [...root.querySelectorAll<HTMLElement>(".lib-tabs button[data-lib-tab]")];
    btns.forEach((btn, idx) => {
      btn.getBoundingClientRect = () => ({ left: idx * 80, right: idx * 80 + 76, top: 0, bottom: 32, width: 76, height: 32, x: idx * 80, y: 0, toJSON: () => ({}) } as DOMRect);
    });
  };
  stubRects();
  const sharesBtn = root.querySelector<HTMLButtonElement>('.lib-tabs button[data-lib-tab="shares"]')!;
  await act(async () => {
    sharesBtn.dispatchEvent(new PointerEvt("pointerdown", { button: 0, clientX: 190, pointerId: 7, bubbles: true, cancelable: true }));
    window.dispatchEvent(new PointerEvt("pointermove", { clientX: 90, pointerId: 7, bubbles: true }));
    window.dispatchEvent(new PointerEvt("pointerup", { clientX: 90, pointerId: 7, bubbles: true }));
    await sleep(30);
  });
  expect(readOrder()).toEqual(["files", "shares", "notes"]);
  expect(location.search).toBe("?tab=notes");
  expect(vaultTabsDb).toEqual(["files", "shares", "notes"]);

  // 3. 通用进入 /library（无显式 ?tab=）默认落在排第一位的「文件」页签；显式 /notes 仍进笔记
  render(null, root);
  history.replaceState(null, "", "/library");
  router.resetRouteForTests();
  expect(location.pathname).toBe("/library");
  expect(location.search).toBe("?tab=files");

  const root2 = await mount(h(LibraryPage, {}));
  await until(() => !!root2.querySelector(".lib-files"));
  expect([...root2.querySelectorAll<HTMLElement>(".lib-tabs button[data-lib-tab]")].map((b) => b.dataset.libTab)).toEqual(["files", "shares", "notes"]);

  // 4. 一键恢复默认顺序
  await act(async () => {
    (root2.querySelector('[data-lib-order-btn="true"]') as HTMLButtonElement).click();
    await sleep(20);
  });
  await act(async () => {
    (root2.querySelector('[data-order-reset="true"]') as HTMLButtonElement).click();
    await sleep(30);
  });
  expect([...root2.querySelectorAll<HTMLElement>(".lib-tabs button[data-lib-tab]")].map((b) => b.dataset.libTab)).toEqual(["notes", "shares", "files"]);
  expect(vaultTabsDb).toEqual(["notes", "shares", "files"]);

  render(null, root2);
  resetFilesStore();
  resetSharesStore();
  resetNotes();
});

test("历史仅存哈希的凭码分享：优雅降级为纯链复制并提示重置，重置后恢复带码直达", async () => {
  resetDb();
  const LEGACY_HASH = "LegacyHashOnly1234567890";
  shareDb = [
    {
      id: LEGACY_HASH,
      token: LEGACY_HASH,
      title: "历史哈希分享",
      summary: "",
      slug: "legacy-hash",
      visibility: "passcode",
      visibilityLabel: "凭码",
      url: `http://127.0.0.1:4517/share/code/${LEGACY_HASH}`,
      plainUrl: `http://127.0.0.1:4517/share/code/${LEGACY_HASH}`,
      path: `/share/code/${LEGACY_HASH}`,
      previewPath: `/share/code/${LEGACY_HASH}?preview=1`,
      isDir: false,
      hasPasscode: true,
      passcode: null,
      passcodeVersion: 1,
      source: null,
      createdAt: "2026-11-01T08:00:00Z",
      expiresAt: null,
      expired: false,
      bytes: 1024,
      revision: 1,
      revisions: [],
    },
  ];
  copied.length = 0;

  const router = await import("../router.ts");
  const { daemonState } = await import("../state.ts");
  const { LibraryPage } = await import("./LibraryPage.tsx");
  const { resetSharesStore } = await import("./shares-store.ts");
  const { resetNotes } = await import("../notes/store.ts");

  daemonState.value = { now: "", pid: 1, queue: 0, vaultRoot: "/v" };
  history.replaceState(null, "", `/library?tab=shares&id=${LEGACY_HASH}`);
  router.resetRouteForTests();

  const root = await mount(h(LibraryPage, {}));
  await click(await until(() => root.querySelector(".lib-sh-toggle")));
  await until(() => root.querySelector(".lib-code-val")?.textContent === "仅存哈希（重置后可带码）");

  const bundleBtn = findBtn(root, "复制链接和访问码") as HTMLButtonElement;
  expect(bundleBtn?.disabled).toBe(true);
  expect(root.querySelector('[data-copy-direct="true"]')).toBeNull();
  await act(async () => { findBtn(root, "复制链接")!.click(); await sleep(20); });
  expect(copied.at(-1)).toBe(`http://127.0.0.1:4517/share/code/${LEGACY_HASH}`);

  // 重置码后立即启用带码直达复制与 #code= 外开链接
  await act(async () => { findBtn(root, "重置码")!.click(); await sleep(40); });
  expect(bundleBtn.disabled).toBe(false);
  expect(root.querySelector('[data-copy-direct="true"]')).toBeTruthy();
  expect((root.querySelector('a[data-open-ext="true"]') as HTMLAnchorElement)?.getAttribute("href"))
    .toBe(`http://127.0.0.1:4517/share/code/${LEGACY_HASH}#code=R5T9Y2`);

  render(null, root);
  resetSharesStore();
  resetNotes();
});
