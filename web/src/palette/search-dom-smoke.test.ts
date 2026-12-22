import { expect, test } from "bun:test";
import { useDomHarness } from "../../test/dom-harness.ts";
import type { SearchHit } from "../types.ts";

const ts = (i: number) => new Date(Date.UTC(2026, 11, 1, 0, 0, i)).toISOString();
const hit: SearchHit = { taskId: "task", field: "message", project: "练习", title: "申请", roleName: "编辑", archived: false,
  at: Date.now(), ord: 0, indexKey: "legacy:task", role: "user", snippet: "首份简历", ts: ts(0) };
const messages = [
  { id: "u", role: "user", text: "旧".repeat(600) + "简历初稿", ts: ts(1) },
  { id: "a", role: "assistant", text: "请修改**简历**", replyTo: "u", ts: ts(2) },
  { id: "new", role: "user", threadId: "u", text: "后来呢", ts: ts(3) },
  { id: "r", role: "assistant", replyTo: "new", text: "已完成", ts: ts(4) },
];
const jumps: string[] = [];
let threadOffline = false;
const { win, mount, act, h, inputValue, pressKey, click, until, calls, settle, render, sleep } = useDomHarness({
  url: "http://127.0.0.1:4517/?tab=work&item=task", cleanupEach: true,
  setup: () => {
    win.HTMLElement.prototype.scrollIntoView = function () {
      if (this.classList.contains("nx-found-word")) jumps.push(this.closest("[data-search-hit]")?.getAttribute("data-role") || "");
    };
  },
  fetch: async ({ path, params }) => {
    if (path === "/api/search") {
      if (params.get("q") === "旧词") {
        await Bun.sleep(500);
        return { hits: [{ ...hit, snippet: "旧词" }] };
      }
      return { hits: [{ ...hit, snippet: "首份**简历**", archived: true }, { ...hit, ord: 1, snippet: "二次简历", at: Date.now() - 9 * 86400000 }] };
    }
    if (path === "/api/dev/messages") return { messages: [{ role: "user", text: "首份简历", ts: ts(0) }], omitted: 0, matchedOrd: 0 };
    if (path === "/api/assistant") {
      if (params.has("threadId") && threadOffline) return new Response("", { status: 503 });
      return { messages: params.has("threadId") ? messages : [] };
    }
    if (path === "/api/decisions") return [];
  },
});

test("防抖后丢弃旧响应，来源和时间联筛，方向键、输入法及回车打开第二条，路由不留关键词", async () => {
  const { Palette } = await import("./Palette.tsx");
  const { searchFocus } = await import("./focus.ts");
  const root = await mount(h(Palette, {}));
  const input = root.querySelector("input")!;
  await click(root.querySelector(".nx-pal-types button:nth-child(2)"));
  await inputValue(input, "旧词", "input", 240);
  await inputValue(input, "简历", "input");
  const [source, time] = root.querySelectorAll("select");
  await inputValue(source, "task", "change");
  await inputValue(time, "7", "change");
  await until(() => root.querySelector("mark"));
  await sleep(350);
  expect(root.querySelectorAll(".nx-pal-item")).toHaveLength(1);
  expect(root.querySelector("mark")?.textContent).toBe("简历");
  expect(root.querySelector(".nx-pal-label")?.textContent).toBe("首份简历");
  expect(root.querySelector(".nx-pal-hint")?.textContent).toContain("任务会话 · 已归档 · 编辑");
  expect(calls.some((c) => c.url.includes("source=task"))).toBeTrue();
  await inputValue(time, "0", "change");
  await pressKey("ArrowDown", input);
  expect(input.getAttribute("aria-activedescendant")).toBe("nx-pal-1");
  await pressKey("Enter", input, { isComposing: true });
  expect(searchFocus.value).toBeNull();
  await pressKey("Enter", input);
  expect(searchFocus.value?.hit.ord).toBe(1);
  expect(location.search).not.toContain(encodeURIComponent("简历"));
});

test("任务加载旧窗口，只定位一次，刷新保持位置，同路由点击可改定位过程内的回复", async () => {
  const { ChatView } = await import("../work/ChatView.tsx");
  const { conversationModel } = await import("../conversation/view-model.ts");
  const { go } = await import("./Palette.tsx");
  const { sessionItems } = await import("./model.ts");
  const rows = [{ role: "user", ts: ts(1), text: "新提问" }, { role: "assistant", ts: ts(2), text: "中途简历修订" },
    { role: "tool", ts: ts(3), name: "Read", text: "摘要" }, { role: "assistant", ts: ts(4), text: "完成" }];
  const view = () => {
    const dev = { messages: [...rows], omitted: 1200, turn: "idle", pending: [] };
    return h(ChatView, { model: conversationModel(dev), dev, agent: "编辑", sessionId: "task", activeTurn: null, error: "" });
  };
  go(sessionItems([hit])[0], "简历");
  const root = await mount(view());
  await until(() => root.querySelector("mark.nx-found-word"));
  expect(root.querySelector("[data-search-hit]")?.getAttribute("data-mi")).toBe("0");
  expect(calls.some((c) => c.url.includes("around=0&indexKey=legacy%3Atask"))).toBeTrue();
  rows.push({ role: "user", ts: ts(5), text: "更新" });
  await act(() => render(view(), root));
  expect(jumps).toEqual(["user"]);
  await act(() => go(sessionItems([{ ...hit, snippet: "中途简历修订", role: "assistant", ord: 1201, ts: ts(2) }])[0], "简历"));
  await settle();
  expect(root.querySelector("[data-search-hit]")?.getAttribute("data-mi")).toBe("1201");
  expect(jumps).toEqual(["user", "assistant"]);
  await act(() => go(sessionItems([{ ...hit, field: "title", ord: undefined }])[0], "简历"));
  expect(root.querySelector(".nx-found-word")).toBeNull();
});

test("归档主对话补拉旧话题，先点回答再选同轮长问题，收起后重复搜索能再次展开", async () => {
  const { AssistantView } = await import("../assistant/AssistantView.tsx");
  const { go } = await import("./Palette.tsx");
  const { sessionItems } = await import("./model.ts");
  const { toastNow } = await import("../state/toast.ts");
  const select = (messageId: string) => go(sessionItems([{ ...hit, taskId: "as:u", ord: undefined, messageId }])[0], "简历");
  select("a");
  const root = await mount(h(AssistantView, { itemId: "as:u" }));
  await until(() => root.querySelector('[data-role="assistant"] strong .nx-found-word'));
  expect(calls.some((c) => c.url === "/api/assistant?threadId=u")).toBeTrue();
  await act(() => select("u"));
  await until(() => root.querySelector('[data-role="user"] .nx-found-word'));
  expect(root.querySelector('[data-search-hit] [data-clamp]')).toBeNull();
  await click(root.querySelector(".nx-as-turn-sep button"));
  expect(root.querySelector("[data-search-hit]")).toBeNull();
  expect(toastNow.value?.text || "").not.toContain("未找到原消息");
  await act(() => select("u"));
  await until(() => root.querySelector('[data-role="user"] .nx-found-word'));
  expect(jumps.slice(-3)).toEqual(["assistant", "user", "user"]);
});

test("旧话题请求失败不误报清理，恢复后再次选同一条可重试并定位", async () => {
  const { AssistantView } = await import("../assistant/AssistantView.tsx");
  const { toastNow } = await import("../state/toast.ts");
  const { go } = await import("./Palette.tsx");
  const { sessionItems } = await import("./model.ts");
  const item = sessionItems([{ ...hit, taskId: "as:u", ord: undefined, messageId: "a" }])[0];
  threadOffline = true;
  go(item, "简历");
  const root = await mount(h(AssistantView, { itemId: "as:u" }));
  await until(() => root.textContent?.includes("话题加载失败"));
  expect(root.textContent).not.toContain("可能已被清理");
  const count = () => calls.filter((c) => c.url === "/api/assistant?threadId=u").length;
  const before = count();
  await click(root.querySelector('[role="alert"] button'));
  await until(() => count() > before && root.textContent?.includes("话题加载失败"));
  threadOffline = false;
  await act(() => go(item, "简历"));
  await until(() => root.querySelector('[data-role="assistant"] strong .nx-found-word'));
  expect(root.textContent).not.toContain("话题加载失败");
  expect(toastNow.value?.text || "").not.toContain("话题加载失败");
});
