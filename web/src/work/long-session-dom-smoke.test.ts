// W5 性能（happy-dom）：1000 条消息的会话，主对话只铺最后 SEG_PAGE 段、过程只铺一轮的最后 SEG_ITEM_CAP 项——
// DOM 规模跟会话长度脱钩；「显示更早」照样能翻。真浏览器里的帧时间见汇报（CDP Performance 采样，dev-next 的 20261104-dmlg / dmlt）。
import { expect, test } from "bun:test";
import { useDomHarness } from "../../test/dom-harness.ts";

const { h, render, act } = useDomHarness({
  url: "http://127.0.0.1:4517/?tab=work&item=long&view=chat",
  defaultReply: {},
});

const ts = (i: number) => new Date(Date.UTC(2026, 10, 4, 0, 0, i)).toISOString();
/** turns 轮、每轮 per 条（1 问 + 工具来回 + 1 条结论） */
function messages(turns: number, per: number) {
  const out: any[] = [];
  for (let n = 0; n < turns; n++) {
    out.push({ role: "user", text: `第 ${n} 轮的问题`, ts: ts(out.length) });
    for (let k = 1; k < per - 1; k++) out.push(k % 2 ? { role: "assistant", text: "", tools: [{ name: "Read", input: { file_path: `src/f${k}.ts` } }], ts: ts(out.length) } : { role: "tool", name: "Read", text: `读到第 ${k} 个文件`, ts: ts(out.length) });
    out.push({ role: "assistant", text: `第 ${n} 轮结论`, ts: ts(out.length) });
  }
  return out;
}
const dev = (msgs: any[]) => ({ messages: msgs, turn: "idle", control: "ownward", backend: "claude", queued: [], pending: [], omitted: 0 });

test("1000 条 / 50 轮：主对话 50 段全铺，DOM 只跟段数走（每段只有问与结论 + 一行过程入口）", async () => {
  const { conversationModel } = await import("../conversation/view-model.ts");
  const { ChatView } = await import("./ChatView.tsx");
  const msgs = messages(50, 20);
  expect(msgs.length).toBe(1000);
  const model = conversationModel({ messages: msgs });
  const root = document.createElement("div"); document.body.appendChild(root);
  const t0 = performance.now();
  await act(() => render(h(ChatView, { model, dev: dev(msgs), agent: "Owner", sessionId: "long", activeTurn: null, error: "" }), root));
  const ms = performance.now() - t0;
  expect(root.querySelectorAll(".nx-seg").length).toBe(50);
  expect(root.querySelectorAll(".nx-msg").length).toBe(100);
  expect(root.querySelectorAll(".nx-proc-entry").length).toBe(50);
  expect(root.getElementsByTagName("*").length).toBeLessThan(1200);
  expect(ms).toBeLessThan(1500);   // happy-dom 很慢，这里只防数量级的退化
  render(null, root);
});

test("1000 条 / 500 轮：主对话只铺最后 60 段，「显示更早的 440 段」一次加一页", async () => {
  const { conversationModel } = await import("../conversation/view-model.ts");
  const { ChatView } = await import("./ChatView.tsx");
  const { segLimit, SEG_PAGE } = await import("../state/session.ts");
  segLimit.value = SEG_PAGE;
  const msgs = messages(500, 2);
  const model = conversationModel({ messages: msgs });
  const root = document.createElement("div"); document.body.appendChild(root);
  await act(() => render(h(ChatView, { model, dev: dev(msgs), agent: "Owner", sessionId: "long", activeTurn: null, error: "" }), root));
  expect(root.querySelectorAll(".nx-seg").length).toBe(SEG_PAGE);
  const more = root.querySelector(".nx-more .nx-btn") as HTMLElement;
  expect(more.textContent).toContain(String(500 - SEG_PAGE));
  await act(() => more.click());
  expect(root.querySelectorAll(".nx-seg").length).toBe(SEG_PAGE * 2);
  // 段的 key 是绝对下标：翻页前后最后一段还是同一个节点（不重建、滚动位置不跳）
  expect(root.querySelector(".nx-seg:last-child")?.getAttribute("data-turn")).toBe("998");
  render(null, root);
  segLimit.value = SEG_PAGE;
});

test("一轮里 1000 条：过程只铺最后一窗，前面折成「更早的 N 项」", async () => {
  const { conversationModel } = await import("../conversation/view-model.ts");
  const { ProcessView } = await import("./ProcessView.tsx");
  const msgs = messages(1, 1000);
  const model = conversationModel({ messages: msgs });
  const root = document.createElement("div"); document.body.appendChild(root);
  await act(() => render(h(ProcessView, { model, dev: dev(msgs), k: 0, onPick: () => {} }), root));
  const n = root.getElementsByTagName("*").length;
  expect(n).toBeLessThan(1500);
  expect(root.textContent).toMatch(/更早|显示全部|展开/);
  render(null, root);
});

test("真实视口（clientHeight > 0）展开 300 轮：段落级虚拟化裁剪窗口、精确补偿上下垫片与分割线，滚动滑窗恒定 < 44 段", async () => {
  const { conversationModel } = await import("../conversation/view-model.ts");
  const { ChatView } = await import("./ChatView.tsx");
  const { segLimit, SEG_PAGE } = await import("../state/session.ts");
  segLimit.value = SEG_PAGE;
  const msgs = messages(500, 4);
  const model = conversationModel({ messages: msgs });
  const root = document.createElement("div"); document.body.appendChild(root);
  try {
    await act(() => render(h(ChatView, { model, dev: dev(msgs), agent: "Owner", sessionId: "virt-scroll", activeTurn: null, error: "" }), root));
    const scroller = root.querySelector(".nx-chat") as HTMLDivElement;
    // 默认 60 段 <= VIRT_THRESHOLD：未开启裁剪
    expect(root.querySelectorAll(".nx-seg").length).toBe(SEG_PAGE);
    expect(root.querySelectorAll(".nx-virt-pad").length).toBe(0);

    // 打桩真实视口高度（800px）与 happy-dom scrollTop 读写，并展开到 300 段（局部索引 0..299，对应绝对 turn 800..1996）
    const fullSpan = 220 + 299 * 235 + 299 * 14;
    const maxSh = 80 + fullSpan + 24;
    let mockTop = maxSh - 800;
    Object.defineProperty(scroller, "clientHeight", { value: 800, configurable: true });
    Object.defineProperty(scroller, "scrollHeight", { value: maxSh, configurable: true });
    Object.defineProperty(scroller, "scrollTop", {
      configurable: true,
      get: () => mockTop,
      set: (v: number) => { mockTop = Math.max(0, Math.min(maxSh - 800, Number(v) || 0)); },
    });
    await act(() => { segLimit.value = 300; });

    // 1) 贴底态：上方裁掉 266 段并挂 data-pos="top" 垫片，下方无垫片，末段保持 :last-child
    const bottomSegs = root.querySelectorAll(".nx-seg");
    expect(bottomSegs.length).toBe(34);
    expect(root.getElementsByTagName("*").length).toBeLessThan(1200);
    const topPadAtBottom = root.querySelector('.nx-virt-pad[data-pos="top"]') as HTMLElement | null;
    expect(Boolean(topPadAtBottom)).toBe(true);
    expect(Boolean(root.querySelector('.nx-virt-pad[data-pos="bottom"]'))).toBe(false);
    expect(bottomSegs[0]?.getAttribute("data-continued")).toBe("true");
    expect(root.querySelector(".nx-seg:last-child")?.getAttribute("data-turn")).toBe(String(499 * 4));
    // 验证 0px 误差公式：topPad = H(0) + 265 * H(i>0) + (266 - 1) * 14 = 220 + 265 * 235 + 265 * 14 = 66205
    expect(topPadAtBottom?.style.height).toBe(`${220 + 265 * 235 + 265 * 14}px`);

    // 2) 滚到中段：上下双垫片同时存在，窗口段数恒定 34，总等效跨度与全量 300 段严格一致（0px 误差）
    scroller.scrollTop = 30_000;
    await act(() => { scroller.dispatchEvent(new Event("scroll")); });
    const midSegs = root.querySelectorAll(".nx-seg");
    expect(midSegs.length).toBe(34);
    expect(midSegs[0]?.getAttribute("data-continued")).toBe("true");
    const midTopPad = root.querySelector('.nx-virt-pad[data-pos="top"]') as HTMLElement | null;
    const midBotPad = root.querySelector('.nx-virt-pad[data-pos="bottom"]') as HTMLElement | null;
    expect(Boolean(midTopPad)).toBe(true);
    expect(Boolean(midBotPad)).toBe(true);
    const mountedSpan = 34 * 235 + 33 * 14;
    expect(parseFloat(midTopPad!.style.height) + 14 + mountedSpan + 14 + parseFloat(midBotPad!.style.height)).toBe(fullSpan);

    // 3) 滚回顶部（scrollTop = 0）：顶部垫片消失，首段无 data-continued，底部垫片承接剩余 266 段
    scroller.scrollTop = 0;
    await act(() => { scroller.dispatchEvent(new Event("scroll")); });
    const topSegs = root.querySelectorAll(".nx-seg");
    expect(topSegs.length).toBe(34);
    expect(Boolean(root.querySelector('.nx-virt-pad[data-pos="top"]'))).toBe(false);
    expect(topSegs[0]?.hasAttribute("data-continued")).toBe(false);
    expect(topSegs[0]?.getAttribute("data-turn")).toBe(String(200 * 4));
    expect(Boolean(root.querySelector('.nx-virt-pad[data-pos="bottom"]'))).toBe(true);

    // 4) 在顶部点击「显示更早」翻页：prepend 锚点把 scrollTop 推到原首段位置并收敛回 34 段常态窗口
    const moreBtn = root.querySelector(".nx-more .nx-btn") as HTMLElement;
    expect(Boolean(moreBtn)).toBe(true);
    await act(() => { moreBtn.click(); });
    expect(root.querySelectorAll(".nx-seg").length).toBeLessThanOrEqual(44);
  } finally {
    render(null, root);
    segLimit.value = SEG_PAGE;
  }
});

test("虚拟化会话命中远端搜索结果：目标轮次在当前窗口外时立即挂载并高亮定位", async () => {
  const { conversationModel } = await import("../conversation/view-model.ts");
  const { ChatView } = await import("./ChatView.tsx");
  const { segLimit, SEG_PAGE } = await import("../state/session.ts");
  const { searchFocus } = await import("../palette/focus.ts");
  const { navigate } = await import("../router.ts");
  navigate({ tab: "work", item: "long" });
  segLimit.value = 300;
  const msgs = messages(500, 2);
  const targetTurn = 240; // 位于已展开 300 段（200..499）前部，远在默认贴底窗口（466..499）之外
  const targetOrd = targetTurn * 2;
  msgs[targetOrd] = { role: "user", text: "定位虚拟窗口外的特殊锚点关键词", ts: ts(targetOrd) };
  const model = conversationModel({ messages: msgs });
  const root = document.createElement("div"); document.body.appendChild(root);
  let locatedRole = "";
  const P = (window as any).HTMLElement.prototype, origScrollIntoView = P.scrollIntoView;
  P.scrollIntoView = function (this: HTMLElement) {
    if (this.classList.contains("nx-found-word")) {
      locatedRole = this.closest("[data-search-hit]")?.getAttribute("data-role") || "";
    }
  };
  try {
    await act(() => render(h(ChatView, { model, dev: dev(msgs), agent: "Owner", sessionId: "long", activeTurn: null, error: "" }), root));
    const scroller = root.querySelector(".nx-chat") as HTMLDivElement;
    const maxSh = 80 + 220 + 299 * 235 + 299 * 14 + 24;
    let mockTop = maxSh - 800;
    Object.defineProperty(scroller, "clientHeight", { value: 800, configurable: true });
    Object.defineProperty(scroller, "scrollHeight", { value: maxSh, configurable: true });
    Object.defineProperty(scroller, "scrollTop", {
      configurable: true,
      get: () => mockTop,
      set: (v: number) => { mockTop = Math.max(0, Math.min(maxSh - 800, Number(v) || 0)); },
    });
    await act(() => { scroller.dispatchEvent(new Event("scroll")); });
    expect(Boolean(root.querySelector(`[data-mi="${targetOrd}"]`))).toBe(false);

    await act(() => {
      searchFocus.value = {
        query: "特殊锚点关键词",
        hit: {
          taskId: "long",
          field: "message",
          project: "internal",
          title: "长会话检索",
          roleName: "Owner",
          archived: false,
          at: Date.now(),
          ord: targetOrd,
          role: "user",
          snippet: "特殊锚点关键词",
          ts: ts(targetOrd),
        },
      };
      render(h(ChatView, { model, dev: dev(msgs), agent: "Owner", sessionId: "long", activeTurn: null, error: "" }), root);
    });
    expect(root.querySelector("[data-search-hit]")?.getAttribute("data-mi")).toBe(String(targetOrd));
    expect(root.querySelector("mark.nx-found-word")?.textContent).toBe("特殊锚点关键词");
    expect(locatedRole).toBe("user");
    expect(root.querySelectorAll(".nx-seg").length).toBeLessThanOrEqual(44);
  } finally {
    P.scrollIntoView = origScrollIntoView;
    searchFocus.value = null;
    render(null, root);
    segLimit.value = SEG_PAGE;
  }
});
