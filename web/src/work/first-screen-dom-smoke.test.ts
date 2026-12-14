// W5 首屏（4519 实测）：打开一件事时 /api/work/items 和 /api/work/items/<id> 各发了两次，/api/dev/messages 排在
// pinned / dismissed / usage / verticals 之后。现在：看板、详情各一次；会话 DTO 不等看板，与它们并行；次要请求等首屏之后
import { expect, test } from "bun:test";
import { useDomHarness } from "../../test/dom-harness.ts";

const ID = "20261103-c8ny";
const card = { id: ID, kind: "task", title: "改首屏", who: { roleName: "Owner", project: "p" }, column: "running", reason: "", pending: 0, nodes: [], conclusion: "", lastAt: 1, links: { sessionId: ID }, seen: true, fresh: false, acts: [] };
const { h, render, act, sleep, calls } = useDomHarness({
  url: "http://127.0.0.1:4517/?tab=work&item=20261103-c8ny&view=chat",
  fetch: async ({ path: u }) => {
    // 看板慢一点：会话请求要在它回来之前就发出去
    if (u === "/api/work/items") {
      await sleep(60);
      return { items: [card], columns: { "needs-you": 0, running: 1, done: 0 }, generatedAt: "" };
    }
    if (u.startsWith("/api/work/items/")) return { ok: true, id: ID, card, item: null, threads: [] };
    if (u.startsWith("/api/dev/messages")) return { messages: [{ role: "user", text: "改首屏", ts: "2026-11-04T00:00:00Z" }], turn: "idle", control: "ownward", backend: "claude", queued: [], pending: [] };
    return { ok: true };
  },
});

test("打开一件事：看板 / 详情各一次，会话与看板并行，次要请求排在会话之后", async () => {
  const { refreshWork } = await import("../state/work.ts");
  const { WorkPage } = await import("./WorkPage.tsx");
  const root = document.createElement("div"); document.body.appendChild(root);
  void refreshWork();   // = state.ts startLive 的那一次；WorkPage 挂载再叫一次，要并成一个
  await act(async () => { render(h(WorkPage, {}), root); await sleep(10); });
  const firstWorkReturn = calls.length;   // 看板还在路上（60ms）
  expect(calls.some((c) => c.url.startsWith("/api/dev/messages?id=20261103-c8ny"))).toBe(true);
  expect(firstWorkReturn).toBeGreaterThan(0);
  // preact test-utils 的 act 把 effect 攒到 act 结束才跑：多轮 act，让「数据回来 → 重画 → effect 判首屏 → 放行次要请求」走完
  for (let i = 0; i < 4; i++) await act(async () => { await sleep(80); });
  const urls = calls.map((c) => c.url);
  const n = (p: (c: string) => boolean) => urls.filter(p).length;
  expect(n((c) => c === "/api/work/items")).toBe(1);
  expect(n((c) => c === `/api/work/items/${ID}`)).toBe(1);
  expect(n((c) => c.startsWith("/api/dev/messages"))).toBe(1);
  const at = (p: string) => urls.findIndex((c) => c.startsWith(p));
  const msgs = at("/api/dev/messages");
  for (const later of ["/api/usage", "/api/sessions/pinned", "/api/projects/dismissed"]) {
    const i = at(later);
    expect(`${later} ${i} :: ${urls.join(" , ")}`).not.toContain(" -1 ::");       // 首屏之后照样会拉
    expect(i).toBeGreaterThan(msgs);
    expect(i).toBeGreaterThan(at("/api/work/items"));
  }
  render(null, root);
});
