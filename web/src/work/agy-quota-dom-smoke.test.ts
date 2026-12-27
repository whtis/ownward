import { expect, test } from "bun:test";
import { useDomHarness } from "../../test/dom-harness.ts";

const endpoint = "/api/usage?provider=agy";
const { mount, h, routes, until, calls, act, unmount } = useDomHarness({ cleanupEach: true, url: "http://127.0.0.1:4517/", lang: "zh-CN" });

test("AGY 任务抽屉和输入区共用查询，失败无残值，重试后恢复且只显示实际窗口", async () => {
  const { UsagePill, ComposerQuota } = await import("./meters.tsx");
  const { firstScreenDone } = await import("../first-screen.ts");
  firstScreenDone();
  const good = { ok: true, agy: { status: "ok", windows: [
    { group: "Gemini", label: "周", percent: 0.4, resetsAt: "2099-02-02T01:00:00Z" },
    { group: "Gemini", label: "5h", percent: 34, resetsAt: "2000-01-01T00:00:00Z" },
    { group: "Claude/GPT", label: "5h", percent: 95 },
    { group: "secret", label: "5h", percent: 78 },
  ] } };
  routes[endpoint] = good;
  const root = await mount(h("div", {}, h(UsagePill, { provider: "agy" }), h(ComposerQuota, { provider: "agy", model: "gemini-4-neon" })));
  const text = () => root.textContent || "";
  await until(() => root.querySelector(".nx-quota-detail"));
  expect(calls.filter(c => c.url === endpoint)).toHaveLength(1);
  expect(text()).toContain("<1%");
  expect(text()).not.toContain("secret");
  expect(text()).not.toContain("34%");
  expect(root.querySelector(".nx-composer-quota")?.textContent).toMatch(/Gemini.*周 <1%/);
  expect(root.querySelector(".nx-composer-quota")?.textContent).not.toContain("95%");
  expect(root.querySelector(".nx-quota-detail")?.textContent).toMatch(/Gemini.*重置.*Claude.*GPT.*95%/);
  for (const [status, expected] of [["failed", "刷新失败"], ["sign_in", "登录"], ["rate_limited", "限频"], ["unavailable", "暂无额度数据"]]) {
    routes[endpoint] = { ok: true, agy: { status, windows: good.agy.windows } };
    await act(() => { document.dispatchEvent(new Event("visibilitychange")); });
    await until(() => text().includes(expected));
    expect(text()).not.toContain("%");
  }
  routes[endpoint] = good;
  await act(() => { document.dispatchEvent(new Event("visibilitychange")); });
  await until(() => text().includes("95%"));
});

test("卸载后迟到的旧读数不覆盖重新打开后的登录状态", async () => {
  const { UsagePill } = await import("./meters.tsx");
  const { firstScreenDone } = await import("../first-screen.ts");
  firstScreenDone();
  let finish!: (value: unknown) => void;
  routes[endpoint] = () => new Promise(resolve => { finish = resolve; });
  const first = await mount(h(UsagePill, { provider: "agy" }));
  await until(() => finish);
  unmount(first);
  routes[endpoint] = { ok: true, agy: { status: "sign_in", windows: [] } };
  const next = await mount(h(UsagePill, { provider: "agy" }));
  await until(() => next.textContent?.includes("登录"));
  await act(async () => {
    finish({ ok: true, agy: { status: "ok", windows: [{ group: "Gemini", label: "5h", percent: 77 }] } });
    await new Promise(r => setTimeout(r, 0));
  });
  expect(next.textContent).toContain("登录");
  expect(next.textContent).not.toContain("77%");
});
