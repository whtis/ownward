// 独立进程：快捷开关必须提交真实配置，成功前不变色，并与设置草稿安全同步。
import { beforeEach, expect, test } from "bun:test";
import { buildSettingsSchema } from "../../../src/config/schema.ts";
import { jsonRes, useDomHarness } from "../../test/dom-harness.ts";
import type { DevMessages, WorkItem } from "../types.ts";

const defaults = await Bun.file(new URL("../../../config.default.json", import.meta.url)).json();
const schema = buildSettingsSchema(defaults);
const tierPath = "/providers/codex/serviceTier";
type Tier = "default" | "priority";
let preference: Tier | "auto" = "default";
let cli: Tier | null = "default";
let revision = 0;
let postFailure = 0;
let beforePost: (() => Promise<void>) | undefined;
let nextCatalog: (() => Promise<unknown>) | undefined;
const snapshot = () => ({
  schemaVersion: 4, sourceDigest: `revision-${revision}`, override: {}, provenance: {},
  effective: { ...defaults, providers: { ...defaults.providers, codex: { ...defaults.providers.codex, serviceTier: preference } } },
});
const catalog = () => ({
  codex: {
    label: "Codex", source: "cli-models", defaultModel: "sol",
    serviceTier: { preference, cli, effective: preference === "auto" ? cli : preference, source: preference === "auto" ? "cli" : "ownward" },
    models: [{ slug: "sol", efforts: ["low"], fast: {} }, { slug: "luna", efforts: ["low"], fast: null }, { slug: "unknown", efforts: ["low"] }],
  }, enabled: { codex: true },
});

const { h, mount, until, act, render, calls, click } = useDomHarness({
  url: "http://127.0.0.1:4517/?tab=work&item=assistant", lang: "zh-CN", cleanupEach: true,
  fetch: async ({ path, method, body }) => {
    if (path === "/api/providers/catalog") {
      const response = nextCatalog;
      nextCatalog = undefined;
      return response ? await response() : catalog();
    }
    if (path === "/api/settings/schema") return schema;
    if (path === "/api/settings/effective") return snapshot();
    if (path === "/api/settings/operations/current") return { operation: null };
    if (path === "/api/settings/validate") return { valid: true, sourceDigest: snapshot().sourceDigest, issues: [], normalizedPatches: body.patches };
    if (path === "/api/system/session-runner-status") return { runner: { ok: true, pendingSettings: [], providers: [] } };
    if (path === "/api/work/items") return { items: [], columns: { "needs-you": 0, running: 0, done: 0 }, generatedAt: "" };
    if (path === "/api/config" && method === "POST") {
      await beforePost?.();
      if (postFailure) return jsonRes({ ok: false, error: { code: "SAVE_FAILED", message: "测试：保存被拒绝" } }, postFailure);
      if (body.sourceDigest !== snapshot().sourceDigest) return jsonRes({ ok: false, error: { code: "STALE_DIGEST", message: "测试：配置已更新" } }, 409);
      expect(body.patches).toHaveLength(1);
      expect(body.patches[0]).toMatchObject({ op: "set", path: tierPath });
      expect(["priority", "default"]).toContain(body.patches[0].value);
      preference = body.patches[0].value;
      revision++;
      return { ok: true, snapshot: snapshot(), effects: ["next-session"] };
    }
    return { ok: true };
  },
});

const switches = (root: ParentNode) => [...root.querySelectorAll<HTMLButtonElement>('button[role="switch"]')];
const posts = () => calls.filter(c => c.path === "/api/config" && c.method === "POST");

beforeEach(async () => {
  preference = "default"; cli = "default"; revision++;
  postFailure = 0; beforePost = undefined; nextCatalog = undefined; calls.length = 0;
  const store = await import("../settings/control-store.ts");
  store.discardDraft();
  await store.loadControl(true);
  const { refreshCatalog } = await import("./catalog.ts");
  await refreshCatalog();
});

test("单击开启和关闭只写 Fast 一项，保存后两个入口及设置快照同步，不进入设置弹窗", async () => {
  const { CodexFastToggle } = await import("./CodexFastToggle.tsx");
  const { caps } = await import("./catalog.ts");
  const store = await import("../settings/control-store.ts");
  const root = await mount(h("div", {}, h(CodexFastToggle, { model: "sol" }), h(CodexFastToggle, { model: "sol" })));
  const [first, second] = switches(root);
  const locationBefore = location.href;
  expect(first.getAttribute("aria-label")).toBe("新会话默认 Fast");
  expect(first.getAttribute("aria-checked")).toBe("false");
  expect(first.textContent).toContain("默认 Fast");
  await click(first);
  await until(() => first.getAttribute("aria-checked") === "true" && !first.disabled);
  expect(second.getAttribute("aria-checked")).toBe("true");
  expect(posts()[0].body).toEqual({ sourceDigest: `revision-${revision - 1}`, patches: [{ op: "set", path: tierPath, value: "priority" }] });
  expect(caps.value.codexTier).toMatchObject({ preference: "priority", effective: "priority", source: "ownward" });
  await until(() => store.shownAt(tierPath) === "priority");
  await click(second);
  await until(() => first.getAttribute("aria-checked") === "false" && !first.disabled);
  expect(second.getAttribute("aria-checked")).toBe("false");
  expect(posts()[1].body.patches).toEqual([{ op: "set", path: tierPath, value: "default" }]);
  await until(() => store.shownAt(tierPath) === "default");
  expect(location.href).toBe(locationBefore);
  expect(root.querySelector('[role="dialog"]')).toBeNull();
});

test("跟随 CLI 已开启时按钮反映真实 Fast，关闭明确保存标准而不退回 auto", async () => {
  const { CodexFastToggle } = await import("./CodexFastToggle.tsx");
  const { refreshCatalog } = await import("./catalog.ts");
  preference = "auto"; cli = "priority";
  await refreshCatalog();
  const root = await mount(h(CodexFastToggle, { model: "sol" }));
  const [button] = switches(root);
  expect(button.getAttribute("aria-checked")).toBe("true");
  await click(button);
  await until(() => button.getAttribute("aria-checked") === "false" && !button.disabled);
  expect(preference).toBe("default");
  expect(posts()[0].body.patches).toEqual([{ op: "set", path: tierPath, value: "default" }]);
  expect(cli).toBe("priority");
});

test("保存尚未完成时保持原档位并禁用所有入口，重复点击只提交一次", async () => {
  const { CodexFastToggle } = await import("./CodexFastToggle.tsx");
  const { codexFastSaving, toggleCodexFast } = await import("./codex-fast.ts");
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  beforePost = () => gate;
  const root = await mount(h("div", {}, h(CodexFastToggle, { model: "sol" }), h(CodexFastToggle, { model: "sol" })));
  const [first, second] = switches(root);
  try {
    await click(first);
    await until(() => posts().length === 1 && first.disabled && second.disabled);
    expect(codexFastSaving.value).toBe(true);
    expect(first.getAttribute("aria-checked")).toBe("false");
    expect(second.getAttribute("aria-checked")).toBe("false");
    await click(second);
    await toggleCodexFast("sol");
    expect(posts()).toHaveLength(1);
  } finally { release(); }
  await until(() => !codexFastSaving.value && first.getAttribute("aria-checked") === "true");
});

test("保存失败不假成功，保留原色和档位并给出可见失败原因", async () => {
  const { CodexFastToggle } = await import("./CodexFastToggle.tsx");
  const { codexFastSaving } = await import("./codex-fast.ts");
  const { toastNow } = await import("../state/toast.ts");
  postFailure = 403;
  const root = await mount(h(CodexFastToggle, { model: "sol" }));
  const [button] = switches(root);
  await click(button);
  await until(() => posts().length === 1 && !codexFastSaving.value);
  expect(button.getAttribute("aria-checked")).toBe("false");
  expect(preference).toBe("default");
  expect(toastNow.value?.text).toContain("保存被拒绝");
});

test("不支持或能力未知不能开启 Fast，已开启仍能一键关闭", async () => {
  const { CodexFastToggle } = await import("./CodexFastToggle.tsx");
  const { refreshCatalog } = await import("./catalog.ts");
  const root = await mount(h("div", {}, h(CodexFastToggle, { model: "luna" }), h(CodexFastToggle, { model: "unknown" })));
  for (const button of switches(root)) {
    expect(button.disabled).toBe(true);
    await click(button);
  }
  expect(posts()).toHaveLength(0);
  preference = "priority";
  await act(async () => { await refreshCatalog(); });
  const [button] = switches(root);
  expect(button.disabled).toBe(false);
  expect(button.getAttribute("aria-checked")).toBe("true");
  await click(button);
  await until(() => button.getAttribute("aria-checked") === "false");
  expect(preference).toBe("default");
});

test("CLI 没有默认档位时标明未知，单击可以明确选择 Fast", async () => {
  const { CodexFastToggle } = await import("./CodexFastToggle.tsx");
  const { refreshCatalog } = await import("./catalog.ts");
  preference = "auto"; cli = null;
  await refreshCatalog();
  const root = await mount(h(CodexFastToggle, { model: "sol" }));
  const [button] = switches(root);
  expect(button.disabled).toBe(false);
  expect(button.title).toMatch(/未知|读取|载入/);
  await click(button);
  await until(() => !button.disabled && button.getAttribute("aria-checked") === "true");
  expect(preference).toBe("priority");
  expect(posts()[0].body.patches).toEqual([{ op: "set", path: tierPath, value: "priority" }]);
});

test("目录未载入时不能提交 Fast，待服务端状态载入后才开放开关", async () => {
  const { CodexFastToggle } = await import("./CodexFastToggle.tsx");
  const { caps, refreshCatalog } = await import("./catalog.ts");
  caps.value = { ...caps.value, codexTier: undefined };
  const root = await mount(h(CodexFastToggle, { model: "sol" }));
  const [button] = switches(root);
  expect(button.disabled).toBe(true);
  await click(button);
  expect(posts()).toHaveLength(0);
  await act(async () => { await refreshCatalog(); });
  expect(button.disabled).toBe(false);
});

test("保留设置页未提交草稿并标记过期，不能借快捷开关自动应用旧草稿", async () => {
  const { CodexFastToggle } = await import("./CodexFastToggle.tsx");
  const store = await import("../settings/control-store.ts");
  store.setField("/providers/agy/mcpServers", [{ name: "demo", command: "demo", args: [] }]);
  await until(() => store.footer.value.canReview);
  const oldDigest = store.snap.value!.sourceDigest;
  const draftBefore = [...store.draft.value.values()];
  store.openReview();
  store.toggleConfirmation("confirmed", true);
  const root = await mount(h(CodexFastToggle, { model: "sol" }));
  await click(switches(root)[0]);
  await until(() => store.validation.value?.stale);
  expect([...store.draft.value.values()]).toEqual(draftBefore);
  expect(store.snap.value?.sourceDigest).toBe(oldDigest);
  expect(store.review.value).toMatchObject({ open: false, checked: [] });
  expect(store.footer.value.canReview).toBe(false);
  await store.approveAndApply();
  expect(posts()).toHaveLength(1);
  store.discardDraft();
  await until(() => store.shownAt(tierPath) === "priority");
});

test("设置页保存回自动后，快捷开关随服务端实际档位同步", async () => {
  const { CodexFastToggle } = await import("./CodexFastToggle.tsx");
  const { refreshCatalog } = await import("./catalog.ts");
  const root = await mount(h(CodexFastToggle, { model: "sol" }));
  const [button] = switches(root);
  expect(button.getAttribute("aria-checked")).toBe("false");
  preference = "auto"; cli = "priority"; revision++;
  await act(async () => { await refreshCatalog(); });
  expect(button.getAttribute("aria-checked")).toBe("true");
  expect(posts()).toHaveLength(0);
  await act(() => { render(h(CodexFastToggle, { model: "sol", disabled: true }), root); });
  expect(switches(root)[0].disabled).toBe(true);
});

test("保存前发起的目录请求迟到时不能把已保存的 Fast 状态覆盖回去", async () => {
  const { CodexFastToggle } = await import("./CodexFastToggle.tsx");
  const { caps, refreshCatalog } = await import("./catalog.ts");
  const { codexFastSaving } = await import("./codex-fast.ts");
  const root = await mount(h(CodexFastToggle, { model: "sol" }));
  const [button] = switches(root);
  const stale = structuredClone(catalog());
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  nextCatalog = async () => { await gate; return stale; };
  const oldRequest = refreshCatalog();
  try {
    await click(button);
    await until(() => !codexFastSaving.value && button.getAttribute("aria-checked") === "true");
    expect(preference).toBe("priority");
  } finally { release(); }
  await act(async () => { await oldRequest; });
  expect(caps.value.codexTier).toMatchObject({ preference: "priority", effective: "priority" });
  expect(button.getAttribute("aria-checked")).toBe("true");
});

test("点击时发现配置已变更则同步状态并提示重试，不覆盖别处新设置", async () => {
  const { CodexFastToggle } = await import("./CodexFastToggle.tsx");
  const { codexFastSaving } = await import("./codex-fast.ts");
  const { toastNow } = await import("../state/toast.ts");
  const root = await mount(h(CodexFastToggle, { model: "sol" }));
  preference = "priority"; revision++;
  await click(switches(root)[0]);
  await until(() => !codexFastSaving.value && switches(root)[0].getAttribute("aria-checked") === "true");
  expect(posts()).toHaveLength(0);
  expect(toastNow.value?.text).toContain("别处更新");
});

test("提交遇到 digest 冲突不自动重放写入，保留原档位并提示失败", async () => {
  const { CodexFastToggle } = await import("./CodexFastToggle.tsx");
  const { codexFastSaving } = await import("./codex-fast.ts");
  const { toastNow } = await import("../state/toast.ts");
  beforePost = async () => { revision++; };
  const root = await mount(h(CodexFastToggle, { model: "sol" }));
  await click(switches(root)[0]);
  await until(() => posts().length === 1 && !codexFastSaving.value);
  expect(posts()).toHaveLength(1);
  expect(preference).toBe("default");
  expect(switches(root)[0].getAttribute("aria-checked")).toBe("false");
  expect(toastNow.value?.text).toContain("配置已更新");
});

const composerItem = (id: string): WorkItem => ({
  id, kind: "task", title: "Fast 交互测试", who: { roleName: "Owner", project: "test" },
  column: "done", reason: "", pending: 0, nodes: [], conclusion: "", lastAt: Date.now(),
  links: { sessionId: id }, seen: true, fresh: false, acts: [],
});

test("新会话输入区模型旁直接提供 Fast 开关，单击保存无需打开任何菜单", async () => {
  const { Composer } = await import("../work/Composer.tsx");
  const root = await mount(h(Composer, {
    item: composerItem("new:fast-toolbar"), target: { kind: "assistant" }, dev: null, startPage: true,
    defaultEngine: { provider: "codex", model: "sol", effort: "low" }, onSend: async () => true,
  }));
  const [button] = switches(root);
  expect(button).toBeTruthy();
  expect(button.closest(".nx-composer-bar")).toBeTruthy();
  expect(button.closest('[role="dialog"]')).toBeNull();
  expect(root.querySelector(".nx-eng-chip")?.contains(button)).toBe(false);
  expect(root.querySelector('[role="dialog"]')).toBeNull();
  expect(root.querySelector(".nx-etp-pop")).toBeNull();
  await click(button);
  await until(() => button.getAttribute("aria-checked") === "true" && !button.disabled);
  expect(posts()).toHaveLength(1);
  expect(root.querySelector('[role="dialog"]')).toBeNull();
  expect(root.querySelector(".nx-etp-pop")).toBeNull();
});

test("已有 Codex 会话直接显示默认开关，当前线程 Fast 标识不随全局默认改变", async () => {
  const { Composer } = await import("../work/Composer.tsx");
  const dev: DevMessages = {
    messages: [], turn: "idle", control: "ownward", backend: "codex", providerId: "codex",
    model: "sol", effort: "low", pending: [], queued: [], codexServiceTier: "priority",
  };
  const root = await mount(h(Composer, {
    item: composerItem("existing-fast-thread"), target: { kind: "session", sessionId: "existing-fast-thread" }, dev,
  }));
  const [button] = switches(root);
  const badge = () => root.querySelector<HTMLElement>(".nx-eng-chip .nx-tier-badge");
  expect(button.parentElement?.classList.contains("nx-composer-bar")).toBe(true);
  expect(button.getAttribute("aria-checked")).toBe("false");
  expect(badge()?.textContent).toBe("Fast");
  expect(badge()?.title).toBe("当前线程已选择 Fast");
  for (const checked of ["true", "false"]) {
    await click(button);
    await until(() => button.getAttribute("aria-checked") === checked && !button.disabled);
    expect(badge()?.textContent).toBe("Fast");
    expect(dev.codexServiceTier).toBe("priority");
    expect(root.querySelector('[role="dialog"]')).toBeNull();
  }
  expect(calls.filter(c => c.method === "POST").map(c => c.path)).toEqual(["/api/config", "/api/config"]);
});

test("Fast 保存中按钮与 Enter 都不能抢先发送 Codex 新草稿，保存成功后发送恢复", async () => {
  const { Composer } = await import("../work/Composer.tsx");
  const { codexFastSaving } = await import("./codex-fast.ts");
  const sent: { text: string; tier: typeof preference }[] = [];
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  beforePost = () => gate;
  const root = await mount(h(Composer, {
    item: composerItem("new:fast-pending-send"), target: { kind: "assistant" }, dev: null, startPage: true,
    defaultEngine: { provider: "codex", model: "sol", effort: "low" },
    onSend: async (text: string) => { sent.push({ text, tier: preference }); return true; },
  }));
  const textarea = root.querySelector("textarea")!;
  const sendButton = root.querySelector<HTMLButtonElement>(".nx-send")!;
  await act(() => { textarea.value = "按新设置开始任务"; textarea.dispatchEvent(new Event("input", { bubbles: true })); });
  try {
    await click(switches(root)[0]);
    await until(() => posts().length === 1 && codexFastSaving.value && sendButton.disabled);
    await click(sendButton);
    await act(() => { textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })); });
    expect(sent).toEqual([]);
    expect(textarea.value).toBe("按新设置开始任务");
  } finally { release(); }
  await until(() => !codexFastSaving.value && !sendButton.disabled);
  await act(() => { textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })); });
  await until(() => sent.length === 1);
  expect(sent).toEqual([{ text: "按新设置开始任务", tier: "priority" }]);
  expect(textarea.value).toBe("");
});

test("Codex 分叉首轮也等待 Fast 保存，之后才向原会话发送首条消息", async () => {
  const { Composer } = await import("../work/Composer.tsx");
  const { codexFastSaving } = await import("./codex-fast.ts");
  const id = "fork-awaiting-first-turn";
  const dev: DevMessages = {
    messages: [], turn: "idle", control: "ownward", backend: "codex", providerId: "codex",
    model: "sol", pending: [], queued: [],
  };
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  beforePost = () => gate;
  const root = await mount(h(Composer, { item: composerItem(id), target: { kind: "session", sessionId: id }, dev }));
  const textarea = root.querySelector("textarea")!;
  const sendButton = root.querySelector<HTMLButtonElement>(".nx-send")!;
  const sends = () => calls.filter(c => c.path === "/api/dev/send");
  await act(() => { textarea.value = "继续分叉任务"; textarea.dispatchEvent(new Event("input", { bubbles: true })); });
  try {
    await click(switches(root)[0]);
    await until(() => posts().length === 1 && codexFastSaving.value && sendButton.disabled);
    await click(sendButton);
    await act(() => { textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })); });
    expect(sends()).toHaveLength(0);
    expect(textarea.value).toBe("继续分叉任务");
  } finally { release(); }
  await until(() => !codexFastSaving.value && !sendButton.disabled);
  await click(sendButton);
  await until(() => sends().length === 1);
  expect(sends()[0].body).toMatchObject({ id, text: "继续分叉任务" });
  expect(preference).toBe("priority");
  expect(textarea.value).toBe("");
});
