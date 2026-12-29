// W4 组件冒烟（happy-dom）：分享浮层的选择态——默认最近一问一答、点选切换、全不选；
// happy-dom 没有 canvas 2D：画不出来要照实说（不留一块白、不假装生成了）；复制 / 系统分享能力不在就不出按钮。
import { expect, test } from "bun:test";
import { useDomHarness } from "../../test/dom-harness.ts";

const { win, act, sleep, click, btnByText, inputValue } = useDomHarness({
  url: "http://127.0.0.1:4517/next/?tab=work&item=x&drawer=task",
});

const MSGS = [{ role: "user", text: "q1" }, { role: "assistant", text: "a1" }, { role: "user", text: "q2 在 /Users/alice/x" }, { role: "assistant", text: "a2" }];
const titleInput = () => document.querySelector<HTMLInputElement>("#nx-share-title")!;

test("分享浮层：默认最近一问一答；点选切换；全不选后提示去选；画不出来照实说", async () => {
  const { openShare, closeShare } = await import("./ShareSheet.tsx");
  // 模拟一个没有图片剪贴板的浏览器（happy-dom 自带 ClipboardItem）
  const ci = (win as any).ClipboardItem; delete (win as any).ClipboardItem;
  await act(async () => { openShare({ project: "app", provider: "claude", messages: MSGS, omitted: 0 }); await sleep(10); });
  const root = document.querySelector(".nx-share")!;
  expect(root).not.toBeNull();
  const picked = () => [...root.querySelectorAll('.nx-share-msg[data-picked="true"] .nx-share-txt')].map((x) => x.textContent);
  expect(picked()).toEqual(["q2 在 /Users/alice/x", "a2"]);
  expect(titleInput().value).toBe("q2 在 ~/x");
  expect((root.querySelector('input[type="checkbox"]') as HTMLInputElement).checked).toBe(true);   // 脱敏默认开
  await act(async () => { (root.querySelectorAll(".nx-share-msg")[0] as HTMLElement).click(); await sleep(5); });
  expect(picked()).toEqual(["q1", "q2 在 /Users/alice/x", "a2"]);
  // happy-dom 没有 canvas 2D：生成失败要显示原因
  await act(async () => { await sleep(260); });
  expect(root.querySelector(".nx-share-preview .nx-state")?.textContent || "").toMatch(/没画出来|正在生成/);
  // 没有 ClipboardItem / canShare：不出复制、系统分享按钮，下载仍在
  const btns = [...root.querySelectorAll(".nx-share-side button")].map((b) => b.textContent);
  expect(btns).not.toContain("复制图片");
  expect(btns).not.toContain("分享…");
  expect(btns).toContain("下载 PNG");
  await act(async () => { ([...root.querySelectorAll("button")].find((b) => b.textContent === "全不选") as HTMLElement).click(); await sleep(5); });
  expect(picked()).toEqual([]);
  expect(titleInput().value).toBe("");
  expect(root.querySelector(".nx-share-preview")?.textContent).toContain("左边选几条消息");
  await act(async () => { closeShare(); });
  (win as any).ClipboardItem = ci;
  expect(document.querySelector(".nx-share")).toBeNull();
});

test("多轮分享：跟随划选、点选和单独回复，手填或清空后不再覆盖，重开重新取题", async () => {
  const { openShare, closeShare } = await import("./ShareSheet.tsx");
  const messages = [
    { role: "user", text: "https://example.org/share/private/old\n更新活动报名链接" },
    { role: "assistant", text: "报名链接已更新" },
    { role: "user", text: "汇总接口是什么？" },
    { role: "assistant", text: "汇总接口是 **weekly-summary**。\n\n## 超时原因\n还需排查。" },
  ];
  const switchTo = (label: string) => click(btnByText(document, label));
  try {
    await act(() => openShare({ messages, omitted: 20, fragments: [{ role: "assistant", text: "## 超时原因", partial: true }] }));
    expect(titleInput().value).toBe("超时原因");
    await switchTo("改成点选消息");
    expect(titleInput().value).toBe("汇总接口是什么");
    await click('.nx-share-msg[data-role="user"][data-picked="true"]');
    expect(titleInput().value).toBe("汇总接口是 weekly-summary");
    await switchTo("回到划选的那段");
    expect(titleInput().value).toBe("超时原因");
    await inputValue(titleInput(), "我写的标题");
    await switchTo("改成点选消息");
    expect(titleInput().value).toBe("我写的标题");
    await inputValue(titleInput(), "");
    await switchTo("回到划选的那段");
    expect(titleInput().value).toBe("");
    await act(() => openShare({ messages: [{ role: "user", text: "如何导出图片？" }, { role: "assistant", text: "点下载 PNG" }] }));
    expect(titleInput().value).toBe("如何导出图片");
  } finally {
    await act(() => closeShare());
  }
});

test("划选分享：只处理当前对话正文，点击保留选区并打开预览，清除选区后收起", async () => {
  const { h, render } = await import("preact");
  const { SelectionShare } = await import("./SelectionShare.tsx");
  const { closeShare } = await import("./ShareSheet.tsx");
  const root = document.createElement("div"), host = document.createElement("div"), outside = document.createElement("div");
  document.body.append(root, outside);
  root.append(host);
  const message = document.createElement("div");
  message.className = "nx-msg";
  message.dataset.role = "user";
  message.innerHTML = '<b>作者</b><div class="nx-msg-text">前缀只选这段后缀</div>';
  root.append(message);
  outside.textContent = "其他区域";
  const rectangle = { left: 120, right: 560, top: 100, bottom: 400 } as DOMRect;
  root.getBoundingClientRect = () => rectangle;
  const selectedRect = [{ left: 220, right: 270, top: 160, bottom: 180, width: 50, height: 20 }] as unknown as DOMRectList;
  const rangeProto = win.Range.prototype;
  const clientRects = Object.getOwnPropertyDescriptor(rangeProto, "getClientRects");
  Object.defineProperty(rangeProto, "getClientRects", { configurable: true, value: () => selectedRect });
  const select = (text: Node, start: number, end: number) => act(async () => {
    const range = document.createRange();
    range.setStart(text, start);
    range.setEnd(text, end);
    const selection = document.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    document.dispatchEvent(new Event("selectionchange"));
    await sleep(260);
  });
  const button = () => root.querySelector<HTMLButtonElement>('[data-act="share-selection"]');
  try {
    await act(async () => { render(h(SelectionShare, { scroll: { current: root }, context: () => ({ messages: MSGS }) }), host); });
    await select(outside.firstChild!, 0, 2);
    expect(button()).toBeNull();
    await select(message.querySelector("b")!.firstChild!, 0, 2);
    expect(button()).toBeNull();
    await act(async () => {
      const bodyText = message.querySelector(".nx-msg-text")!.firstChild!;
      const label = document.createElement("span");
      label.textContent = "时间";
      root.append(label);
      const range = document.createRange();
      range.setStart(bodyText, bodyText.textContent!.length);
      range.setEnd(label.firstChild!, 2);
      document.getSelection()!.removeAllRanges();
      document.getSelection()!.addRange(range);
      document.dispatchEvent(new Event("selectionchange"));
      await sleep(260);
      label.remove();
    });
    expect(button()).toBeNull();
    await select(message.querySelector(".nx-msg-text")!.firstChild!, 2, 6);
    expect(button()?.getAttribute("aria-label")).toBe("分享所选");
    expect(button()?.querySelector('svg[aria-hidden="true"]')).not.toBeNull();
    const bar = root.querySelector<HTMLElement>(".nx-selection")!;
    expect(bar.querySelectorAll("button")).toHaveLength(1);
    expect(bar.style.left).toBe("278px");
    await act(async () => {
      document.getSelection()!.removeAllRanges();
      document.dispatchEvent(new Event("selectionchange"));
      await sleep(260);
    });
    expect(button()).toBeNull();
    await select(message.querySelector(".nx-msg-text")!.firstChild!, 2, 6);
    const down = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
    button()!.dispatchEvent(down);
    expect(down.defaultPrevented).toBe(true);
    await act(async () => { button()!.click(); await sleep(25); });
    expect(document.querySelector(".nx-share-txt")?.textContent).toBe("只选这段");
    expect(titleInput().value).toBe("只选这段");
    await act(async () => { closeShare(); });

    const report = document.createElement("div");
    report.dataset.shareReport = "";
    report.innerHTML = '<b>任务</b><div class="nx-md">角色结论正文</div>';
    root.append(report);
    await select(report.querySelector(".nx-md")!.firstChild!, 2, 4);
    expect(button()).not.toBeNull();
    await act(async () => { button()!.click(); await sleep(25); });
    expect(document.querySelector(".nx-share-txt")?.textContent).toBe("结论");
    expect(titleInput().value).toBe("结论");

    const collapsed = message.querySelector<HTMLElement>(".nx-msg-text")!;
    collapsed.dataset.clamp = "true";
    collapsed.getBoundingClientRect = () => ({ bottom: 170 } as DOMRect);
    await select(collapsed.firstChild!, 2, 6);
    expect(button()).toBeNull();
  } finally {
    await act(async () => { closeShare(); render(null, host); });
    if (clientRects) Object.defineProperty(rangeProto, "getClientRects", clientRects);
    else Reflect.deleteProperty(rangeProto, "getClientRects");
    root.remove(); outside.remove();
  }
});

test("分享图底栏品牌图标绘制新版柴犬掌柜阿柴，不再绘制旧蓝青折线图标", async () => {
  const { drawLogo } = await import("./render.ts");
  const fills: string[] = [];
  const strokes: string[] = [];
  const calls: string[] = [];
  let currentFill = "";
  let currentStroke = "";
  const ctx = {
    get fillStyle() { return currentFill; },
    set fillStyle(v: string) { currentFill = v; },
    get strokeStyle() { return currentStroke; },
    set strokeStyle(v: string) { currentStroke = v; },
    lineWidth: 1,
    lineCap: "butt",
    lineJoin: "miter",
    save: () => calls.push("save"),
    restore: () => calls.push("restore"),
    translate: () => calls.push("translate"),
    scale: () => calls.push("scale"),
    beginPath: () => calls.push("beginPath"),
    closePath: () => calls.push("closePath"),
    moveTo: () => calls.push("moveTo"),
    lineTo: () => calls.push("lineTo"),
    quadraticCurveTo: () => calls.push("quadraticCurveTo"),
    bezierCurveTo: () => calls.push("bezierCurveTo"),
    arc: () => calls.push("arc"),
    ellipse: () => calls.push("ellipse"),
    fill: () => { calls.push("fill"); fills.push(currentFill); },
    stroke: () => { calls.push("stroke"); strokes.push(currentStroke); },
  } as unknown as CanvasRenderingContext2D;

  drawLogo(ctx, 26, 100, 18);

  expect(fills).not.toContain("#111720");
  expect(fills).not.toContain("#47c7f4");
  expect(strokes).not.toContain("#63a8ff");
  expect(fills).toContain("#161E2A");
  expect(fills).toContain("#E08631");
  expect(fills).toContain("#E58D37");
  expect(fills).toContain("#F8F4EC");
  expect(fills).toContain("#3A3F4B");
  expect(fills).toContain("#E5A246");
  expect(strokes).toContain("#231F20");
  expect(calls[0]).toBe("save");
  expect(calls.at(-1)).toBe("restore");
});

test("划选表格和同一行多格都保留列边界、样式、换行和字面竖线", async () => {
  const { htmlToMd, blocks } = await import("./text.ts");
  const table = document.createElement("table");
  table.innerHTML = "<thead><tr><th>列一</th><th>列二</th></tr></thead><tbody><tr><td><b>A|B</b></td><td><code>test</code><br>50%</td></tr></tbody>";
  const selected = document.createRange();
  selected.selectNodeContents(table.querySelector("tbody tr")!);
  const values = ["**A|B**", "`test`<br>50%"];
  expect(blocks(htmlToMd(selected.cloneContents()))).toMatchObject([{ type: "table", rows: [values] }]);
  expect(blocks(htmlToMd(table))).toMatchObject([{ type: "table", rows: [["列一", "列二"], values] }]);
});

test("分享图 Canvas 逐格绘制，脱敏后保留样式，与围栏内的原始 Markdown 分开", async () => {
  const { renderCard } = await import("./render.ts");
  const proto = win.HTMLCanvasElement.prototype, original = proto.getContext;
  const drawn: { text: string; x: number; y: number; font: string }[] = [];
  const ctx = new Proxy({
    font: "",
    measureText: (s: string) => ({ width: s.length * 7 }),
    fillText(text: string, x: number, y: number) { drawn.push({ text, x, y, font: this.font }); },
  }, { get: (target, key) => Reflect.get(target, key) ?? (() => {}) });
  proto.getContext = (() => ctx) as unknown as typeof original;
  try {
    const text = "| 列名 | 数值 |\n|---|---|\n| **总计** | `125` |\n| /Users/alice/test | `2` |\n\n~~~md\n| **原样** | `2` |\n~~~";
    renderCard({ format: "pc", theme: "memo", redact: true, title: "", messages: [{ role: "assistant", text }] });
    const find = (s: string) => drawn.find((d) => d.text === s)!;
    expect(find("总计").font).toContain("600");
    expect(find("125").font).toContain("Menlo");
    expect(find("125").y).toBe(find("总计").y);
    expect(find("125").x + 21).toBeCloseTo(find("2").x + 7);
    expect(find("~/test").y).toBeGreaterThan(find("总计").y);
    expect(drawn.some((d) => d.text.includes("alice"))).toBeFalse();
    expect(drawn.filter((d) => /[`|│]|\*\*/.test(d.text)).map((d) => d.text)).toEqual(["| **原样** | `2` |"]);
    drawn.length = 0;
    renderCard({ format: "mobile", theme: "memo", redact: true, title: "", messages: [{ role: "user", text: text.split("\n\n")[0], images: 1 }] });
    expect(find("列名").y).toBeGreaterThan(find("“").y + 18);
    expect(find("总计").y).toBe(find("125").y);
    expect(drawn.find((d) => d.text.startsWith("🖼 1 "))!.y).toBeGreaterThan(find("~/test").y);
  } finally {
    proto.getContext = original;
  }
});
