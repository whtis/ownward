import { expect, test } from "bun:test";
import { useDomHarness } from "../../test/dom-harness.ts";

const sample = await Bun.file(new URL("../../../test/contract/payloads/draft_model_page.json", import.meta.url)).json();
const models = ["gpt-test", "gpt-mini"];
const { h, mount, click, until, calls, cleanup } = useDomHarness({
  cleanupEach: true,
  fetch: ({ path }) => path === "/api/providers/catalog" ? {
    draftModelPage: "v1", enabled: { codex: true },
    codex: { models: models.map(slug => ({ slug, efforts: ["low"] })) },
  } : {},
});

test("仅限草稿模式，原列表仍能选，失败可以原地返回，未点击时不请求页面", async () => {
  const { EngineTuplePicker } = await import("../EngineTuplePicker.tsx");
  const { refreshCatalog, applyCatalog } = await import("./catalog.ts");
  await refreshCatalog();
  for (const draftModelPage of ["v2", 1, null, undefined]) {
    expect(applyCatalog({ codex: { models: [] }, draftModelPage })?.draftModelPage).toBeUndefined();
  }
  const selected: string[] = [];
  for (const mode of ["global", "session", "draft"] as const) {
    const root = await mount(h(EngineTuplePicker, {
      mode, anchor: null, ariaLabel: "模型", value: { provider: "codex", model: models[0], effort: "" },
      onClose() {}, onApply(next) { selected.push(next.model); },
    }));
    const button = root.querySelector<HTMLButtonElement>("[data-act=compare-models]");
    expect(!!button).toBe(mode === "draft");
    expect(calls.some(c => c.path.includes("draft-model-page"))).toBe(false);
    if (button) {
      await click(button);
      await until(() => root.querySelector("[role=status]")?.textContent?.includes("不可用"));
      await click(root.querySelector<HTMLButtonElement>("button")!);
      await click(root.querySelectorAll<HTMLButtonElement>(".nx-etp-model")[1]);
      expect(selected).toEqual(["gpt-mini"]);
      expect(calls.some(c => c.method !== "GET")).toBe(false);
    }
    cleanup();
  }
});

test("v1 只保留目录中的选择操作，拒绝任意 URL、脚本、文件、嵌套导航与额外属性", async () => {
  const { modelDocument } = await import("./DraftModelPage.tsx");
  const html = modelDocument(sample, models)!;
  expect(html).toContain('data-pick="gpt-mini"');
  expect(html).not.toContain("href=");
  expect(html).toContain("default-src 'none'");
  expect(modelDocument({ ...sample, version: 2 }, models)).toBeNull();
  expect(modelDocument(sample, ["gpt-test"])).toBeNull();
  for (const html of [
    sample.html + "<input type=file>", sample.html + "<script></script>", sample.html + "<p onclick='x'>x</p>",
    sample.html.replace("model.invalid", "model.invalid.example"), sample.html.replace("<style>", "<style>@import 'x';"),
    sample.html.replace("gpt-mini", "gpt-mini?bad"), sample.html + "x".repeat(65536), sample.html + "<p>",
    sample.html + "<main>".repeat(17) + "</main>".repeat(17), sample.html.replace("<strong>", "<a href=\"https://model.invalid/pick/gpt-test\">"),
  ]) expect(modelDocument({ version: 1, html }, models)).toBeNull();
});

test("桌面远程档案必须匹配工作台源，切主机后旧页面不再可信", async () => {
  const { trustedDraftHost } = await import("./DraftModelPage.tsx");
  const desktop = { isDesktop: true, isRemote: true, serverOrigin: location.origin };
  (window as any).__ownwardDesktop = desktop;
  try {
    expect(trustedDraftHost()).toBe(true);
    desktop.serverOrigin = "https://other.example";
    expect(trustedDraftHost()).toBe(false);
    desktop.serverOrigin = "";
    expect(trustedDraftHost()).toBe(false);
  } finally { delete (window as any).__ownwardDesktop; }
});

test("无 Content-Length 的超限页面在读完之前取消", async () => {
  const { readModelPage } = await import("./DraftModelPage.tsx");
  let cancelled = false;
  const body = new ReadableStream({
    start(controller) { controller.enqueue(new Uint8Array(32768)); controller.enqueue(new Uint8Array(32768)); },
    cancel() { cancelled = true; },
  });
  expect(await readModelPage(new Response(body, { headers: { "content-type": "application/json" } }))).toBeNull();
  expect(cancelled).toBe(true);
});
