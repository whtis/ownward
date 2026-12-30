import { expect, test } from "bun:test";
import { useDomHarness } from "../../test/dom-harness.ts";

const quotaSample = await Bun.file(new URL("../../../test/contract/payloads/quota_guide_page.json", import.meta.url)).json();
const capsSample = await Bun.file(new URL("../../../test/contract/payloads/model_capabilities_page.json", import.meta.url)).json();
const forkSample = await Bun.file(new URL("../../../test/contract/payloads/fork_guide_page.json", import.meta.url)).json();

const { h, mount, click, until, act, calls, routes, cleanup } = useDomHarness({
  cleanupEach: true,
  lang: "zh-CN",
  defaultReply: {},
});

test("只读 v1 校验接受三份生产契约样例，拒绝任何链接、脚本、属性、表单与越界嵌套", async () => {
  const { readOnlyDocument, hostInfoEndpoint, readInfoPage } = await import("./HostInfoPage.tsx");
  const qDoc = readOnlyDocument(quotaSample)!;
  const cDoc = readOnlyDocument(capsSample)!;
  const fDoc = readOnlyDocument(forkSample)!;
  expect(qDoc).toContain("default-src 'none'");
  expect(qDoc).toContain("Codex 额度说明");
  expect(cDoc).toContain("Codex 模型能力详情");
  expect(fDoc).toContain("Codex 会话分叉说明");
  expect(hostInfoEndpoint("quota-guide", "codex")).toBe("/api/providers/quota-guide-page?v=1&lang=zh&provider=codex");
  expect(hostInfoEndpoint("quota-guide", "evil")).toBeNull();
  expect(hostInfoEndpoint("quota-guide", "codex", "priority")).toBeNull();
  expect(hostInfoEndpoint("model-capabilities", "claude")).toBe("/api/providers/model-capabilities-page?v=1&lang=zh&provider=claude");
  expect(hostInfoEndpoint("model-capabilities", "evil")).toBeNull();
  expect(hostInfoEndpoint("fork-guide", "codex", "priority")).toBe("/api/providers/fork-guide-page?v=1&lang=zh&provider=codex&tier=priority");
  expect(hostInfoEndpoint("fork-guide", "claude")).toBe("/api/providers/fork-guide-page?v=1&lang=zh&provider=claude");
  expect(hostInfoEndpoint("fork-guide", "agy")).toBeNull();
  expect(hostInfoEndpoint("fork-guide", "codex", "fast")).toBeNull();

  expect(readOnlyDocument({ ...quotaSample, version: 2 })).toBeNull();
  for (const badHtml of [
    quotaSample.html + '<a href="https://model.invalid/pick/gpt-test">link</a>',
    quotaSample.html + "<script>alert(1)</script>",
    quotaSample.html + "<input type=file>",
    quotaSample.html + "<form></form>",
    quotaSample.html + "<p onclick='x'>x</p>",
    quotaSample.html.replace("<style>", "<style>@import 'https://x';"),
    quotaSample.html.replace("<style>", "<style>main{background:url(x)}"),
    quotaSample.html.replace("<style>", "<style>\\31"),
    quotaSample.html + "x".repeat(65536),
    quotaSample.html + "<section>".repeat(17) + "</section>".repeat(17),
    quotaSample.html + "<p>",
    "<style>p{}</style>plain text without tags",
  ]) {
    expect(readOnlyDocument({ version: 1, html: badHtml })).toBeNull();
  }

  // 分块超限在读完前取消
  let cancelled = false;
  const body = new ReadableStream({
    start(controller) { controller.enqueue(new Uint8Array(32768)); controller.enqueue(new Uint8Array(32768)); },
    cancel() { cancelled = true; },
  });
  expect(await readInfoPage(new Response(body, { headers: { "content-type": "application/json" } }))).toBeNull();
  expect(cancelled).toBe(true);
});

test("模型能力详情入口受 sharedInfoPages=v1 控制，懒加载且失败可原地返回原列表", async () => {
  const { EngineTuplePicker } = await import("../EngineTuplePicker.tsx");
  const { refreshCatalog, applyCatalog } = await import("./catalog.ts");
  expect(applyCatalog({ codex: { models: [] }, sharedInfoPages: { modelCapabilities: "v2" } })?.sharedInfoPages).toBeUndefined();

  routes["/api/providers/catalog"] = {
    enabled: { codex: true, claude: true },
    codex: { models: [{ slug: "gpt-test", efforts: ["low"] }, { slug: "gpt-mini", efforts: ["low"] }] },
    claude: { models: ["sonnet"], efforts: ["high"] },
    sharedInfoPages: { modelCapabilities: "v1", quotaGuide: "v1" },
  };
  routes["/api/providers/model-capabilities-page"] = capsSample;
  await refreshCatalog(true);

  const selected: string[] = [];
  const root = await mount(h(EngineTuplePicker, {
    mode: "session",
    anchor: null,
    ariaLabel: "模型",
    value: { provider: "codex", model: "gpt-test", effort: "low" },
    onClose() {},
    onApply(next) { selected.push(next.model); },
  }));
  const btn = root.querySelector<HTMLButtonElement>("[data-act=model-capabilities]");
  expect(btn).not.toBeNull();
  expect(calls.some((c) => c.path.includes("model-capabilities-page"))).toBe(false);

  await click(btn!);
  await until(() => root.querySelector('iframe[data-host-info="model-capabilities"]'));
  expect(calls.some((c) => c.path === "/api/providers/model-capabilities-page" && c.url.includes("provider=codex"))).toBe(true);

  // Escape 先退回列表而不是关掉整个选择器
  await act(() => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
  await until(() => root.querySelector("[data-act=model-capabilities]"));
  await click(root.querySelectorAll<HTMLButtonElement>(".nx-etp-model")[1]);
  expect(selected).toEqual(["gpt-mini"]);
  expect(calls.some((c) => c.method !== "GET")).toBe(false);
  cleanup();
});

test("额度说明入口受 quotaGuidePage=v1 控制，不改变原读数，Escape 先回概览再关弹层", async () => {
  const { ComposerQuota } = await import("../work/meters.tsx");
  const { firstScreenDone } = await import("../first-screen.ts");
  firstScreenDone();

  routes["/api/usage"] = {
    ok: true,
    quotaGuidePage: "v1",
    codex: { fetchedAt: "2026-12-30T03:58:00Z", windows: [{ label: "周", percent: 42, resetsAt: "2099-01-01T02:00:00Z" }] },
  };
  routes["/api/providers/quota-guide-page"] = quotaSample;

  const root = await mount(h(ComposerQuota, { provider: "codex" }));
  const trigger = await until(() => root.querySelector<HTMLButtonElement>(".nx-composer-quota"));
  await until(() => trigger.textContent?.includes("42%"));
  await click(trigger);
  const guideBtn = await until(() => document.querySelector<HTMLButtonElement>("[data-act=quota-guide]"));
  expect(calls.some((c) => c.path.includes("quota-guide-page"))).toBe(false);

  await click(guideBtn);
  await until(() => document.querySelector('iframe[data-host-info="quota-guide"]'));
  expect(calls.some((c) => c.path === "/api/providers/quota-guide-page" && c.url.includes("provider=codex"))).toBe(true);

  await act(() => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
  await until(() => document.querySelector("[data-act=quota-guide]"));
  await act(() => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
  expect(document.querySelector(".nx-quota-pop")).toBeNull();
  cleanup();
});

test("分叉说明入口受 forkGuidePage=v1 控制，懒加载携带引擎与档位，Escape 先收起说明而不关闭抽屉", async () => {
  const { Drawer } = await import("../work/Drawer.tsx");
  const { conversationModel } = await import("../conversation/view-model.ts");
  const { navigate } = await import("../router.ts");
  const { applyCatalog } = await import("./catalog.ts");
  expect(applyCatalog({ codex: { models: [] }, sharedInfoPages: { forkGuide: "v2" } })?.sharedInfoPages).toBeUndefined();
  expect(applyCatalog({ codex: { models: [] }, sharedInfoPages: { forkGuide: "v1" } })?.sharedInfoPages).toEqual({ forkGuide: "v1" });

  routes["/api/providers/fork-guide-page"] = forkSample;
  navigate({ tab: "work", item: "t-fork", drawer: "task" });

  const item = {
    id: "t-fork",
    kind: "task",
    title: "测试分叉说明",
    who: { roleName: "研发", project: "ownward" },
    column: "done",
    reason: "",
    pending: 0,
    nodes: [],
    conclusion: "",
    lastAt: Date.now(),
    startedAt: "2026-12-30T03:50:00Z",
    links: { sessionId: "t-fork" },
    seen: true,
    fresh: false,
    acts: [],
  };
  const baseDev = {
    messages: [{ role: "user", text: "你好", ts: "2026-12-30T03:50:00Z" }],
    turn: "idle",
    control: "ownward",
    backend: "codex",
    providerId: "codex",
    model: "gpt-test",
    codexServiceTier: "priority" as const,
    operability: "active",
    pending: [],
    queued: [],
    quotaUnavailable: true,
  };

  // 未开启或未知版本时不渲染分叉说明按钮
  const model = conversationModel(baseDev as any);
  const offRoot = await mount(h(Drawer, { item: item as any, model, dev: baseDev as any, task: null, sessionId: "t-fork", tab: "task" }));
  await click(offRoot.querySelector("[data-act=fork]")!);
  expect(offRoot.querySelector("[data-act=fork-guide]")).toBeNull();
  cleanup();

  navigate({ tab: "work", item: "t-fork", drawer: "task" });
  const root = await mount(h(Drawer, {
    item: item as any,
    model,
    dev: { ...baseDev, forkGuidePage: "v1" } as any,
    task: null,
    sessionId: "t-fork",
    tab: "task",
  }));
  await click(root.querySelector("[data-act=fork]")!);
  const guideBtn = await until(() => root.querySelector<HTMLButtonElement>("[data-act=fork-guide]"));
  expect(calls.some((c) => c.path.includes("fork-guide-page"))).toBe(false);

  await click(guideBtn);
  await until(() => root.querySelector('iframe[data-host-info="fork-guide"]'));
  expect(calls.some((c) =>
    c.path === "/api/providers/fork-guide-page"
    && c.url.includes("provider=codex")
    && c.url.includes("tier=priority"),
  )).toBe(true);

  await act(() => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
  await until(() => root.querySelector("[data-act=fork-guide]"));
  expect(root.querySelector(".nx-fork-confirm")).not.toBeNull();
  expect(calls.some((c) => c.method !== "GET")).toBe(false);
  cleanup();
});
