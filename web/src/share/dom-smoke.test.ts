// W4 组件冒烟（happy-dom）：分享浮层的选择态——默认最近一问一答、点选切换、全不选；
// happy-dom 没有 canvas 2D：画不出来要照实说（不留一块白、不假装生成了）；复制 / 系统分享能力不在就不出按钮。
import { afterAll, beforeAll, expect, test } from "bun:test";
import { Window } from "happy-dom";

const win = new Window({ url: "http://127.0.0.1:4517/next/?tab=work&item=x&drawer=task" });
const g = globalThis as any;
const KEYS = ["window", "document", "navigator", "location", "history", "localStorage", "sessionStorage", "HTMLElement", "HTMLTextAreaElement", "HTMLInputElement", "HTMLSelectElement", "HTMLDialogElement", "HTMLCanvasElement",
  "Element", "Node", "Text", "Event", "KeyboardEvent", "MouseEvent", "CustomEvent", "matchMedia", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame", "addEventListener", "removeEventListener", "dispatchEvent", "DocumentFragment", "SVGElement", "Range", "getSelection"];
const saved: Record<string, unknown> = {};
let act: any;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

beforeAll(async () => {
  for (const k of KEYS) { saved[k] = g[k]; const v = (win as any)[k]; g[k] = typeof v === "function" && /^[a-z]/.test(k) ? v.bind(win) : v; }
  ({ act } = await import("preact/test-utils"));
  // 整目录合跑时 router.ts 是上一个文件加载的：按这个文件的 location 重来一遍（评审 L1）
  (await import("../router.ts")).resetRouteForTests();
});
afterAll(() => { for (const k of Object.keys(saved)) g[k] = saved[k]; win.close(); });

const MSGS = [{ role: "user", text: "q1" }, { role: "assistant", text: "a1" }, { role: "user", text: "q2 在 /Users/alice/x" }, { role: "assistant", text: "a2" }];

test("分享浮层：默认最近一问一答；点选切换；全不选后提示去选；画不出来照实说", async () => {
  const { openShare, closeShare } = await import("./ShareSheet.tsx");
  // 模拟一个没有图片剪贴板的浏览器（happy-dom 自带 ClipboardItem）
  const ci = (win as any).ClipboardItem; delete (win as any).ClipboardItem;
  await act(async () => { openShare({ title: "登录页闪退", project: "app", provider: "claude", messages: MSGS as any, omitted: 0 }); await sleep(10); });
  const root = document.querySelector(".nx-share")!;
  expect(root).not.toBeNull();
  const picked = () => [...root.querySelectorAll('.nx-share-msg[data-picked="true"] .nx-share-txt')].map((x) => x.textContent);
  expect(picked()).toEqual(["q2 在 /Users/alice/x", "a2"]);
  expect((root.querySelector("#nx-share-title") as HTMLInputElement).value).toBe("登录页闪退");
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
  expect(root.querySelector(".nx-share-preview")?.textContent).toContain("左边选几条消息");
  await act(async () => { closeShare(); });
  (win as any).ClipboardItem = ci;
  expect(document.querySelector(".nx-share")).toBeNull();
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
    await act(async () => { render(h(SelectionShare, { scroll: { current: root }, context: () => ({ title: "测试", messages: MSGS as any }) }), host); });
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
    expect(button()?.textContent).toBe("分享所选");
    expect(button()?.style.top).toBe("186px");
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
    await act(async () => { closeShare(); });

    const report = document.createElement("div");
    report.dataset.shareReport = "";
    report.innerHTML = '<b>任务</b><div class="nx-md">角色结论正文</div>';
    root.append(report);
    await select(report.querySelector(".nx-md")!.firstChild!, 2, 4);
    expect(button()).not.toBeNull();
    await act(async () => { button()!.click(); await sleep(25); });
    expect(document.querySelector(".nx-share-txt")?.textContent).toBe("结论");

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
