import { expect, test } from "bun:test";
import { useDomHarness } from "../../test/dom-harness.ts";

const { mount, h, routes, calls, click, act, render, until } = useDomHarness({
  cleanupEach: true, lang: "zh-CN", defaultReply: {},
});
const data = { ok: true,
  claude: { windows: [{ label: "5h", percent: 0 }, { label: "周", percent: 100 }] },
  codex: { fetchedAt: "2026-12-27T00:00:00Z", windows: [{ label: "周", percent: 25, resetsAt: "2099-01-01T02:00:00Z" }] },
};

test("输入框只看当前会话，和详情共用一次请求，重置和更新在点击后显示，失败不留旧数据", async () => {
  const { ComposerQuota, UsagePill } = await import("./meters.tsx");
  const { firstScreenDone } = await import("../first-screen.ts");
  firstScreenDone();
  routes["/api/usage"] = data;
  const view = (provider: string) => h("div", {}, h(ComposerQuota, { provider }), h(UsagePill, { provider }));
  const root = await mount(view("codex"));
  const button = await until(() => root.querySelector<HTMLButtonElement>(".nx-composer-quota"));
  await until(() => button.textContent?.includes("25%"));
  expect(calls.filter(c => c.path === "/api/usage")).toHaveLength(1);
  expect(button.textContent).toContain("额度已用 周 25%");
  expect(button.textContent).not.toContain("5h");
  expect(button.textContent).not.toContain("重置");
  await click(button);
  expect(document.querySelector(".nx-quota-pop")?.textContent).toMatch(/Codex.*账号额度.*25%.*重置.*更新/);
  await act(() => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
  expect(document.querySelector(".nx-quota-pop")).toBeNull();
  expect(document.activeElement).toBe(button);
  await act(() => { render(view("claude"), root); });
  expect(button.textContent).toContain("5h 0% · 周 100%");
  expect(button.textContent).not.toContain("25%");
  routes["/api/usage"] = { ok: false };
  await act(() => { document.dispatchEvent(new Event("visibilitychange")); });
  await until(() => button.textContent?.includes("额度刷新失败"));
  expect(root.textContent).not.toContain("%");
  await act(() => { render(view("pi"), root); });
  expect(root.querySelector(".nx-composer-quota")).toBeNull();
});

test("新会话的周额度按已用比例绘制，短时窗口独立，刷新失败时不呈现空环或旧值", async () => {
  const { ComposerQuota } = await import("./meters.tsx");
  const { firstScreenDone } = await import("../first-screen.ts");
  firstScreenDone();
  routes["/api/usage"] = data;
  const view = (provider: string) => h(ComposerQuota, { provider, startPage: true });
  const root = await mount(view("codex"));
  const button = root.querySelector<HTMLButtonElement>(".nx-composer-quota")!;
  const arcs = () => [...button.querySelectorAll("circle[stroke-dasharray]")].map(el => el.getAttribute("stroke-dasharray"));
  await until(() => button.textContent?.includes("25%"));
  expect(button.textContent).toBe("周额度已用 25%");
  expect(button.getAttribute("aria-label")).toBe("Codex · 周额度已用 25%");
  expect(arcs()).toEqual(["25 100"]);
  await click(button);
  expect(document.querySelector(".nx-quota-pop")?.textContent).toMatch(/Codex.*账号额度.*25%.*重置.*更新/);
  await act(() => { document.body.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true })); });
  expect(document.querySelector(".nx-quota-pop")).toBeNull();
  await act(() => { render(view("claude"), root); });
  expect([...button.querySelectorAll(".nx-start-window")].map(el => el.textContent)).toEqual(["5h 已用 0%", "周额度已用 100%"]);
  expect(arcs()).toEqual(["0 100", "100 100"]);
  routes["/api/usage"] = { ok: false };
  await act(() => { document.dispatchEvent(new Event("visibilitychange")); });
  await until(() => button.textContent === "额度刷新失败");
  expect(arcs()).toEqual([]);
});

test("主助手绑定优先于全局引擎，缺少绑定时不猜，发送不带预览引擎", async () => {
  const { daemonState } = await import("../state.ts");
  const { Composer } = await import("./Composer.tsx");
  routes["/api/usage"] = data;
  daemonState.value = { activeEngine: { provider: "claude" }, assistantEngine: { provider: "claude" } } as any;
  let sent: unknown[] = [];
  const view = (provider?: string) => h(Composer, { item: { id: "assistant:t", kind: "task" }, target: { kind: "assistant" },
    dev: null, defaultEngine: { provider }, onSend: async (...args: unknown[]) => { sent = args; return true; } });
  const root = await mount(view("codex"));
  await until(() => root.querySelector(".nx-composer-quota")?.textContent?.includes("25%"));
  expect(root.querySelector(".nx-eng-chip")?.textContent).toContain("Codex");
  const field = root.querySelector("textarea")!;
  field.value = "follow up";
  field.dispatchEvent(new Event("input", { bubbles: true }));
  await click(root.querySelector(".nx-send"));
  expect(sent[0]).toBe("follow up");
  expect(sent[3]).toBeUndefined();
  await act(() => { render(view(), root); });
  expect(root.querySelector(".nx-composer-quota")).toBeNull();
});

test("角色续聊按实际账号显示，切到新派不复用非默认账号，目标失效时隐藏", async () => {
  const { RoleChat } = await import("../role-workspace/RoleChat.tsx");
  const { roles } = await import("../roles/store.ts");
  const { daemonState } = await import("../state.ts");
  roles.value = [{ id: "r", name: "R", primaryProject: "project" }];
  daemonState.value = { activeEngine: { provider: "codex" } } as any;
  routes["/api/usage"] = { ...data, codex: { ...data.codex, nonDefaultAccount: true } };
  const endpoint = "/api/dev/messages?id=active&tail=0";
  routes[endpoint] = { providerId: "codex", messages: [] };
  const root = await mount(h(RoleChat, { itemId: "role-chat:r", initial: {
    ok: true, roles: [{ roleId: "r", activeTaskId: "active" }], items: [], total: 0, nextCursor: null,
  } }));
  const quota = () => root.querySelector(".nx-composer-quota");
  await until(() => quota()?.textContent?.includes("25%"));
  expect(quota()?.textContent).toContain("Codex");
  const [resume, create] = root.querySelectorAll(".nx-rc-mode-btn");
  await click(create);
  await until(() => root.querySelector(".nx-eng-chip") && !quota());
  routes[endpoint] = { providerId: "codex", quotaUnavailable: true };
  await click(resume);
  await until(() => calls.filter(c => c.url === endpoint).length === 2);
  expect(quota()).toBeNull();
});

test("分叉失败、无效回执或离开后才成功，都不抢走新打开的会话", async () => {
  const { forkSession } = await import("../new/relay-entry.tsx");
  const { navigate, route } = await import("../router.ts");
  navigate({ tab: "work", item: "a" });
  const endpoint = "/api/dev/fork";
  for (const reply of [{ ok: true }, { ok: false, msg: "不可用" }, { ok: true, task: { id: "a" } }]) {
    routes[endpoint] = reply;
    expect(await forkSession("a")).toBeFalse();
    expect(route.value.item).toBe("a");
  }
  routes[endpoint] = { ok: true, task: { id: "b" } };
  const pending = forkSession("a");
  navigate({ item: "c" });
  expect(await pending).toBeTrue();
  expect(route.value.item).toBe("c");
});
