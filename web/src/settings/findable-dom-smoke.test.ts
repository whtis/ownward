// 设置项找得到（2026-11-09「编码流水线我没找到设置的地方」）：新分节「编码流水线」渲染出跳过评审等勾选框；
// 导航顶上的搜索框搜「评审」能把 /pipeline/coding/skip 找出来、就地勾选进草稿；搜不到给空态，Esc 清空回到原分节。
// 2026-11-09 重排后：组头点了带 field= 跳过去定位第一个命中；分节自己画控件的（审批策略）给定位链接。
// schema 用 config.default.json 现场生成（同 daemon 的 GET /api/settings/schema），不连生产端口。装法照同目录 dom-smoke.test.ts。
import { expect, test } from "bun:test";
import { buildSettingsSchema } from "../../../src/config/schema.ts";
import { useDomHarness } from "../../test/dom-harness.ts";

const CONF = await Bun.file(new URL("../../../config.default.json", import.meta.url)).json();
const SCHEMA = buildSettingsSchema(CONF);

const { h, render, act, mount, until, sleep, inputValue } = useDomHarness({
  url: "http://127.0.0.1:4517/?tab=settings&item=dispatch",
  routes: {
    "/api/settings/schema": SCHEMA,
    "/api/settings/effective": { schemaVersion: 2, sourceDigest: "d", effective: CONF, override: {}, provenance: {} },
    "/api/settings/operations/current": { operation: null },
    "/api/settings/validate": { valid: true, issues: [], normalizedPatches: [] },
  },
});

const field = (root: Element, ptr: string) => [...root.querySelectorAll(".nx-set-field")].find((x) => x.querySelector(".nx-set-ptr")?.textContent === ptr) as HTMLElement | undefined;
const search = async (root: Element, v: string) => {
  const i = root.querySelector(".nx-set-search-in") as HTMLInputElement;
  await inputValue(i, v, "input", 10);
  return i;
};

test("「派发」分节：默认项在第一块，Worktree 在第二块，卡住巡检收进「高级」", async () => {
  const { SettingsPage } = await import("./SettingsPage.tsx");
  const root = await mount(h(SettingsPage, {}));
  await until(() => field(root, "/dispatch/defaults/dir"));
  expect(root.querySelector("#nx-set-title")?.textContent).toBe("派发");
  const [defaults] = [...root.querySelectorAll(".nx-set-panel")] as HTMLElement[];
  expect(defaults!.querySelector("h3")?.textContent).toBe("派发默认值");
  const adv = root.querySelector(".nx-set-details") as HTMLElement;
  expect(adv.querySelector("summary")?.textContent).toContain("高级");
  expect(field(adv, "/watchdog/stuckMinutes")).toBeTruthy();
  expect(field(adv, "/dispatch/defaults/dir")).toBeUndefined();
  render(null, root);
});

test("搜「卡住」：跨分节找出 /watchdog/enabled，按分节分组，就地勾选进草稿；组头点了跳到那一节并展开高级", async () => {
  const { SettingsPage } = await import("./SettingsPage.tsx");
  const { draft, discardDraft } = await import("./control-store.ts");
  const { navigate } = await import("../router.ts");
  discardDraft();
  navigate({ tab: "settings", item: "general" });
  const root = await mount(h(SettingsPage, {}));
  await until(() => root.querySelector(".nx-set-search-in"));
  await search(root, "卡住");
  await until(() => root.querySelector('.nx-set-hit[data-section="dispatch"] .nx-set-field'));
  expect(root.querySelector("#nx-set-title")?.textContent).toBe("搜索结果");
  const grp = root.querySelector('.nx-set-hit[data-section="dispatch"]') as HTMLElement;
  expect(grp.querySelector(".nx-set-hit-go")?.textContent).toContain("派发");
  const wdField = grp.querySelector('[data-field="/watchdog/enabled"]') as HTMLElement | null;
  expect(wdField).toBeTruthy();
  expect(field(grp, "/watchdog/stuckMinutes")).toBeTruthy();
  const cb = wdField!.querySelector('input[type="checkbox"]') as HTMLInputElement;
  await act(async () => { cb.checked = false; cb.dispatchEvent(new Event("change", { bubbles: true })); await sleep(10); });
  expect(draft.value.get("/watchdog/enabled")).toEqual({ op: "set", path: "/watchdog/enabled", value: false });
  await act(async () => { (grp.querySelector(".nx-set-hit-go") as HTMLElement).click(); await sleep(20); });
  expect(root.querySelector("#nx-set-title")?.textContent).toBe("派发");
  await until(() => root.querySelector('[data-field="/watchdog/enabled"][data-flash="true"]'));
  expect((root.querySelector(".nx-set-details") as HTMLDetailsElement).open).toBe(true);
  expect(location.search).toBe("?tab=settings&item=dispatch");
  expect((root.querySelector(".nx-set-search-in") as HTMLInputElement).value).toBe("");
  discardDraft();
  render(null, root);
});

test("搜不到：写「没有匹配的设置项」；Esc 清空回到原分节；旧 item=usage 落到「系统状态」且搜 usage 命中该节", async () => {
  const { SettingsPage } = await import("./SettingsPage.tsx");
  const { navigate } = await import("../router.ts");
  navigate({ tab: "settings", item: "usage" });
  const root = await mount(h(SettingsPage, {}));
  await until(() => root.querySelector(".nx-set-search-in"));
  await until(() => location.search === "?tab=settings&item=status");
  const i = await search(root, "zzzz没有这一项");
  await until(() => root.querySelector('.nx-state[data-state="empty"]'));
  expect(root.querySelector('.nx-state[data-state="empty"]')?.textContent).toBe("没有匹配的设置项");
  await act(async () => { i.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); await sleep(10); });
  expect(i.value).toBe("");
  expect(root.querySelector("#nx-set-title")?.textContent).toBe("系统状态");
  await search(root, "用量");
  await until(() => root.querySelector('.nx-set-hit[data-section="status"]'));
  expect(root.querySelector('.nx-set-hit[data-section="status"]')?.getAttribute("data-only-name")).toBe("true");
  // 审批策略由「审批」节自己画：搜得到，给定位链接（不就地改）
  await search(root, "高危命令");
  await until(() => root.querySelector('.nx-set-hit[data-section="approvals"] .nx-set-hit-jump'));
  const jump = root.querySelector('.nx-set-hit[data-section="approvals"] .nx-set-hit-jump') as HTMLElement;
  expect(jump.textContent).toContain("高危命令档位");
  await act(async () => { jump.click(); await sleep(20); });
  expect(root.querySelector("#nx-set-title")?.textContent).toBe("审批");
  await until(() => root.querySelector('.nx-set-policy-row[data-field~="/approval/highRisk"][data-flash="true"]'));
  expect(location.search).toBe("?tab=settings&item=approvals");
  render(null, root);
});
