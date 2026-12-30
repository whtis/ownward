// 独立进程。区分 Codex 实际线程、CLI、Ownward 默认值，以及外部修改后的草稿。
import { expect, test } from "bun:test";
import { buildSettingsSchema } from "../../../src/config/schema.ts";
import { useDomHarness } from "../../test/dom-harness.ts";
const conf = await Bun.file(new URL("../../../config.default.json", import.meta.url)).json();
const schema = buildSettingsSchema(conf);
const fork = "/providers/codex/fork", tier = "/providers/codex/serviceTier";
let digest = "one", result: unknown = null;
const { h, mount, until, act, render, sleep, calls } = useDomHarness({
  url: "http://127.0.0.1:4517/?tab=settings&item=system&field=%2Fproviders%2Fcodex%2Ffork",
  fetch: ({ path, body }) => {
    if (path === "/api/providers/catalog") return { codex: {
      label: "Codex", source: "cli-models", defaultModel: "sol",
      serviceTier: { preference: "auto", effective: "priority", cli: "priority", source: "cli" },
      models: [{ slug: "sol", efforts: ["low"], fast: {} }, { slug: "luna", efforts: ["low"], fast: null }],
    }, enabled: { codex: true } };
    if (path === "/api/settings/schema") return schema;
    if (path === "/api/settings/effective") return { schemaVersion: 4, sourceDigest: digest, effective: conf, override: {}, provenance: {} };
    if (path === "/api/settings/validate") return { valid: true, sourceDigest: digest, issues: [], normalizedPatches: (body as any).patches };
    if (path === "/api/settings/operations/current") return { operation: null };
    if (path === "/api/dev/fork") return result;
    if (path === "/api/work/items") return { items: [] };
    if (path === "/api/system/session-runner-status") return { runner: { ok: true, pendingSettings: ["/providers/agy/command"], providers: [] } };
    return { ok: true };
  },
});
const field = (root: Element, ptr: string) => root.querySelector<HTMLElement>('[data-field="' + ptr + '"]');

test("旧书签直达模型和分叉，读 CLI Fast，修改只产生一项，不支持的模型禁选 Fast", async () => {
  const { SettingsPage } = await import("./SettingsPage.tsx");
  const store = await import("./control-store.ts");
  const { navigate } = await import("../router.ts");
  const root = await mount(h(SettingsPage, {}));
  try {
    await until(() => field(root, fork)?.dataset.flash);
    expect(root.querySelector("#nx-set-title")?.textContent).toBe("模型");
    expect(document.activeElement).toBe(field(root, fork)!.querySelector("input"));
    await until(() => field(root, tier)?.querySelector('[data-codex-tier="priority"]'));
    const sel = field(root, tier)!.querySelector("select")!;
    expect(sel.value).toBe("auto");
    expect(field(root, tier)!.textContent).toContain("跟随 CLI · Fast");
    await act(async () => { sel.value = "default"; sel.dispatchEvent(new Event("change", { bubbles: true })); });
    expect([...store.draft.value.values()]).toEqual([{ op: "set", path: tier, value: "default" }]);
    expect(field(root, tier)!.textContent).toContain("Ownward 默认 · 标准");
    await act(async () => { store.setField("/providers/codex/defaultModel", "luna"); });
    expect(sel.querySelector<HTMLOptionElement>('option[value="priority"]')?.disabled).toBe(true);
    await act(async () => { store.discardDraft(); navigate({ item: "models", field: "/llm/agyModel" }); await sleep(40); });
    await until(() => location.search === "?tab=settings&item=models" && field(root, "/llm/agyModel"));
    expect(store.draft.value.size).toBe(0);
    const { reloadStatus } = await import("./effects.ts");
    expect(reloadStatus("/providers/agy/command")).toContain("待服务重载");
  } finally { render(null, root); store.discardDraft(); }
});

test("会话菜单把实际档位和默认 Fast 开关分开，旧线程不推断", async () => {
  const { EngineTuplePicker } = await import("../EngineTuplePicker.tsx");
  const view = (codexServiceTier?: "default" | "priority", model = "sol") => h(EngineTuplePicker, {
    anchor: null, mode: "session", ariaLabel: "测试", codexServiceTier,
    value: { provider: "codex", model, effort: "low" }, onApply() {}, onClose() {},
  });
  const root = await mount(view("default"));
  try {
    await until(() => root.querySelector('.nx-etp-tier [role="switch"]')?.getAttribute("aria-checked") === "true");
    expect(root.textContent).toContain("本会话档位 · 标准");
    expect(root.textContent).toContain("用于新会话和分叉，已有会话保留原档位");
    await act(async () => { render(view(), root); });
    expect(root.textContent).toContain("本会话档位 · 未知");
    await act(async () => { render(view("priority", "luna"), root); await sleep(30); });
    await until(() => root.textContent?.includes("已选 Fast，当前模型不支持"));
    expect(root.querySelector('[data-act="open-codex-tier"]')).toBeNull();
    expect(root.querySelector<HTMLButtonElement>('[role="switch"]')!.disabled).toBe(false);
  } finally { render(null, root); }
});

test("分叉仅开关关闭可跳转，勾选保留原档，重复点击只提交一次，普通分叉不传原档", async () => {
  const { forkSession, pendingFork } = await import("../new/relay-entry.tsx");
  const { toastNow } = await import("../state/toast.ts");
  const { route } = await import("../router.ts");
  result = { ok: false, errorCode: "SESSION_FORK_UNSUPPORTED", msg: "此引擎不支持" };
  expect(await forkSession("a")).toBe(false);
  expect(toastNow.value?.action).toBeUndefined();
  expect(calls.filter(x => x.path === "/api/dev/fork").at(-1)?.body).toEqual({ id: "a" });
  result = { ok: false, errorCode: "SESSION_FORK_UNSUPPORTED", setting: fork, msg: "未开启" };
  await forkSession("a", "priority");
  toastNow.value?.action?.run();
  expect(pendingFork.value).toEqual({ id: "a", tier: "priority" });
  expect(route.value.field).toBe(fork);
  result = { ok: true, task: { id: "b" } };
  expect(await Promise.all([forkSession("a", "priority"), forkSession("a", "priority")])).toEqual([true, false]);
  expect(pendingFork.value).toBeNull();
  expect(route.value.item).toBe("b");
  const submissions = calls.filter(x => x.path === "/api/dev/fork");
  expect(submissions.length).toBe(3);
  expect(submissions.at(-1)?.body).toEqual({ id: "a", inheritCodexServiceTier: "priority" });
});

test("外部重载不挪用草稿的旧位置和高风险确认，放弃后才读新快照", async () => {
  const store = await import("./control-store.ts");
  await store.loadControl(true);
  store.setField("/providers/agy/mcpServers", [{ name: "demo", command: "demo", args: [] }]);
  await until(() => store.footer.value.canReview);
  store.openReview();
  store.toggleConfirmation("confirmed", true);
  digest = "two";
  await store.loadControl(true);
  expect(store.validation.value?.stale).toBe(true);
  expect(store.review.value).toMatchObject({ open: false, checked: [] });
  expect(store.snap.value?.sourceDigest).toBe("one");
  store.setField(fork, true);
  expect(store.footer.value.canReview).toBe(false);
  await store.approveAndApply();
  expect(calls.some(r => r.path === "/api/config")).toBe(false);
  store.discardDraft();
  await until(() => store.snap.value?.sourceDigest === "two");
});

test("清除部署的引擎覆盖时保留下层模型，仅删除同层显式覆盖", async () => {
  const store = await import("./control-store.ts");
  await store.loadControl(true);
  const old = store.snap.value!;
  const activeEngine = { provider: "claude", model: "opus", effort: "high" };
  store.snap.value = { ...old, writeLayer: "overlay", inherited: { activeEngine },
    effective: { activeEngine: { ...activeEngine, provider: "codex", effort: "" } },
    provenance: { "/activeEngine/provider": "overlay", "/activeEngine/effort": "overlay", "/activeEngine/model": "override" } };
  try {
    store.resetField("/activeEngine/provider");
    expect([...store.draft.value.values()]).toEqual([
      { op: "remove", path: "/activeEngine/provider" }, { op: "remove", path: "/activeEngine/effort" },
    ]);
    expect(store.shownAt("/activeEngine/model")).toBe("opus");
    expect(store.shownAt("/activeEngine/effort")).toBe("high");
  } finally { store.discardDraft(); store.snap.value = old; }
});

test("开关关闭时从任务跳入仍可勾选父档，勾选本身不发起分叉", async () => {
  const { SettingsPage } = await import("./SettingsPage.tsx");
  const { openForkSettings, pendingFork } = await import("../new/relay-entry.tsx");
  const count = () => calls.filter(x => x.path === "/api/dev/fork").length;
  const before = count();
  openForkSettings("previous", { availableTier: "priority" });
  const root = await mount(h(SettingsPage, {}));
  try {
    const option = await until(() => field(root, fork)?.querySelector<HTMLInputElement>(".nx-fork-tier input"));
    expect(option.checked).toBe(false);
    expect(field(root, fork)?.textContent).toContain("共用工作目录");
    await act(async () => { option.click(); });
    expect(pendingFork.value?.tier).toBe("priority");
    expect(count()).toBe(before);
    expect(field(root, fork)?.textContent).not.toContain("并分叉");
  } finally { render(null, root); }
});
