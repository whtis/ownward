// 设置 → 审批 冒烟（happy-dom）：四道门 / 策略四个真开关（config.approval，改了进草稿并走 /api/settings/validate）/ 已记住的授权表（范围徽标、批于链到那件事、旧规则标出来）/
// 「导出旧规则并清空」先页内确认、确认后先下载再 POST /api/approvals/revoke-many 只带旧规则 id；「全部撤销」取消就不打。
import { afterAll, beforeAll, expect, test } from "bun:test";
import { Window } from "happy-dom";

const win = new Window({ url: "http://127.0.0.1:4517/?tab=settings&item=approvals" });
const g = globalThis as any;
const KEYS = ["window", "document", "navigator", "location", "history", "localStorage", "sessionStorage", "HTMLElement", "HTMLTextAreaElement", "HTMLInputElement", "HTMLSelectElement", "HTMLDialogElement",
  "Element", "Node", "Text", "Event", "KeyboardEvent", "MouseEvent", "CustomEvent", "matchMedia", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame", "addEventListener", "removeEventListener", "dispatchEvent", "DocumentFragment", "SVGElement"];
const saved: Record<string, unknown> = {};
const calls: { url: string; method: string; body: any }[] = [];
let h: any, render: any, act: any;
const NOW = Date.now();
const RULES = [
  { id: "old-1", scope: "global", kind: "bash", pattern: "git status", createdAt: new Date(NOW - 86400_000 * 9).toISOString(), hits: 3 },
  { id: "old-2", scope: "session", sessionId: "20261020-aaaa", kind: "bash", pattern: "ls", createdAt: new Date(NOW - 86400_000 * 3).toISOString(), hits: 0 },
  { id: "new-1", scope: "global", kind: "bash", pattern: "git commit", createdAt: new Date(NOW - 3600_000).toISOString(), expiresAt: new Date(NOW + 2400_000).toISOString(), hits: 1,
    taskId: "20261104-f3k2", decisionId: "20261104-f3k2:r1", origin: { taskId: "20261104-f3k2", title: "修派发弹窗最近目录排序", roleName: "ownward Owner", project: "ownward" } },
];
const leaf = (type: string, d: unknown) => ({ type, tier: "public", default: d, metadata: { editable: true, sensitive: false, restart: "paired-release", risk: "low" } });
const APPROVAL = { highRisk: "session", precheck: { enabled: false, engine: "codex", timeoutSec: 45 }, mobileQuickAllow: true, oneAtATime: true };
const SCHEMA = { version: 2, nodes: {
  approval: { type: "object", tier: "public", default: APPROVAL, children: {
    highRisk: leaf("string", "session"), mobileQuickAllow: leaf("boolean", true), oneAtATime: leaf("boolean", true),
    precheck: { type: "object", tier: "public", default: APPROVAL.precheck, children: { enabled: leaf("boolean", false), engine: leaf("string", "codex"), timeoutSec: leaf("number", 45) } },
  } },
  dispatch: { type: "object", tier: "public", default: { defaults: { permission: "" } }, children: {
    defaults: { type: "object", tier: "public", default: { permission: "" }, children: { permission: leaf("string", "") } },
  } },
} };
const reply = (url: string): unknown => {
  if (url === "/api/settings/schema") return SCHEMA;
  if (url === "/api/settings/effective") return { schemaVersion: 2, sourceDigest: "dg", effective: { approval: APPROVAL, dispatch: { defaults: { permission: "" } } }, override: {}, provenance: {} };
  if (url === "/api/settings/operations/current") return { operation: null };
  if (url === "/api/settings/validate") return { valid: true, issues: [], redactedDiff: [], risk: { level: "low", confirmations: [] } };
  if (url === "/api/approvals") return RULES;
  if (url === "/api/decisions") return [];
  if (url === "/api/approvals/revoke-many") return { ok: true, msg: "已撤销 2 条", revoked: 2, backup: "/tmp/x.json" };
  return { ok: true };
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

beforeAll(async () => {
  for (const k of KEYS) { saved[k] = g[k]; const v = (win as any)[k]; g[k] = typeof v === "function" && /^[a-z]/.test(k) ? v.bind(win) : v; }
  saved.fetch = g.fetch;
  g.fetch = async (url: string, init?: RequestInit) => {
    const u = String(url).split("?")[0]!;
    calls.push({ url: u, method: init?.method || "GET", body: init?.body ? JSON.parse(String(init.body)) : null });
    return new Response(JSON.stringify(reply(u)), { status: 200 });
  };
  ({ h, render } = await import("preact"));
  ({ act } = await import("preact/test-utils"));
  (await import("../router.ts")).resetRouteForTests();
});
afterAll(() => { for (const k of Object.keys(saved)) g[k] = saved[k]; win.close(); });

const posts = (u: string) => calls.filter((c) => c.method === "POST" && c.url === u);
const click = async (el: Element | null | undefined) => { expect(el).toBeTruthy(); await act(async () => { (el as HTMLElement).click(); await sleep(20); }); };
async function mountApprovals() {
  const { loadControl, discardDraft } = await import("./control-store.ts");
  discardDraft();
  await loadControl(true);
  const { ApprovalsSection } = await import("./ApprovalsSection.tsx");
  const { ConfirmHost } = await import("./Confirm.tsx");
  const root = document.createElement("div"); document.body.appendChild(root);
  await act(() => render(h("div", {}, h(ApprovalsSection, {}), h(ConfirmHost, {})), root));
  await act(async () => { await sleep(30); });
  return root;
}
const confirmBox = (root: Element) => root.querySelector(".nx-set-confirm");
const confirmOk = (root: Element) => root.querySelector(".nx-set-confirm .nx-set-confirm-acts .nx-btn:not(.ghost)");
const confirmCancel = (root: Element) => root.querySelector(".nx-set-confirm .nx-set-confirm-acts .nx-btn.ghost");

test("四道门四格、策略四行是真开关、已记住的授权表：范围徽标、角色·项目、批于链到那件事、旧规则标出来", async () => {
  const root = await mountApprovals();
  expect(root.querySelectorAll(".nx-set-gate").length).toBe(4);
  expect(root.querySelector(".nx-set-gates")?.textContent).toContain("预制草稿外发");
  expect(root.querySelectorAll(".nx-set-policy-row").length).toBe(5);
  expect(root.querySelectorAll(".nx-set-policy-state").length).toBe(0);   // 不再写「固定行为 / 未实现」
  expect([...root.querySelectorAll(".nx-set-policy [role='radio']")].map((x) => [x.getAttribute("data-val"), x.getAttribute("aria-checked")])).toEqual([["", "true"], ["safe", "false"], ["session", "true"], ["always-ask", "false"]]);
  expect([...root.querySelectorAll<HTMLInputElement>(".nx-set-policy input[type='checkbox']")].map((x) => [x.getAttribute("data-ptr"), x.checked]))
    .toEqual([["/approval/precheck/enabled", false], ["/approval/mobileQuickAllow", true], ["/approval/oneAtATime", true]]);
  expect((root.querySelector(".nx-set-policy input[data-ptr='/approval/precheck/timeoutSec']") as HTMLInputElement).value).toBe("45");
  // 预审引擎只住「模型」一节（2026-11-09）：这里一行只读，点了去模型节定位那一项
  const ref = root.querySelector(".nx-set-modelref") as HTMLElement;
  expect(ref.textContent).toContain("用的引擎：codex");
  expect(root.querySelector(".nx-set-policy-row[data-field~='/approval/precheck/timeoutSec']")).toBeTruthy();
  await click(ref.querySelector("button"));
  expect(location.search).toBe("?tab=settings&item=models&field=%2Fapproval%2Fprecheck%2Fengine");
  const rows = [...root.querySelectorAll(".nx-set-rules tbody tr")];
  expect(rows.length).toBe(3);
  expect(rows.map((r) => r.querySelector(".nx-set-scope")?.getAttribute("data-scope"))).toEqual(["global", "session", "window"]);
  expect(rows.map((r) => r.querySelector(".nx-set-scope")?.textContent)).toEqual(["总是", "本任务", "2 小时"]);
  expect(rows[2]!.querySelector(".nx-set-rule-who")?.textContent).toBe("ownward Owner · ownward");
  const link = rows[2]!.querySelector(".nx-set-rule-task") as HTMLAnchorElement;
  expect(link.textContent).toBe("修派发弹窗最近目录排序");
  expect(link.getAttribute("href")).toBe("?tab=work&item=20261104-f3k2&view=chat");
  expect(rows[2]!.querySelector(".nx-set-rule-at")?.textContent).toContain("还剩");
  expect(rows[0]!.getAttribute("data-legacy")).toBe("true");
  expect(rows[0]!.querySelector(".nx-set-rule-who")?.textContent).toContain("旧规则");
  expect(rows[1]!.querySelector(".nx-set-rule-task")?.textContent).toBe("20261020-aaaa");   // 本任务的旧规则：sessionId 就是那件事
  expect(rows[0]!.textContent).toContain("命中 3 次");
  await click(link);
  expect(location.search).toBe("?tab=work&item=20261104-f3k2");
  render(null, root);
});

test("导出旧规则（2 条）并清空：先页内确认，不确认不打；确认后先下载 JSON（只含旧规则）再 POST revoke-many 只带旧规则 id", async () => {
  const io = (await import("./ApprovalsSection.tsx")).io;
  const downloads: { name: string; rules: string[] }[] = [];
  io.download = (name, text) => downloads.push({ name, rules: JSON.parse(text).rules.map((r: { id: string }) => r.id) });
  const root = await mountApprovals();
  const btn = root.querySelector('[data-act="export-clear"]');
  expect(btn?.textContent).toBe("导出旧规则（2 条）并清空");
  calls.length = 0;
  await click(btn);
  expect(posts("/api/approvals/revoke-many")).toEqual([]);
  expect(confirmBox(root)?.textContent).toContain("导出 2 条旧规则并清空？");
  await click(confirmCancel(root));
  expect(posts("/api/approvals/revoke-many")).toEqual([]);
  expect(downloads).toEqual([]);
  await click(root.querySelector('[data-act="export-clear"]'));
  await click(confirmOk(root));
  expect(downloads).toEqual([{ name: expect.stringContaining("approval-rules-legacy-"), rules: ["old-1", "old-2"] }]);
  expect(posts("/api/approvals/revoke-many").map((c) => c.body)).toEqual([{ ids: ["old-1", "old-2"] }]);
  expect(calls.filter((c) => c.url === "/api/approvals" && c.method === "GET").length).toBeGreaterThanOrEqual(1);   // 撤完重拉
  render(null, root);
});

test("全部撤销：确认后 POST revoke-many 带全部 id；取消不打", async () => {
  const root = await mountApprovals();
  calls.length = 0;
  await click(root.querySelector('[data-act="revoke-all"]'));
  expect(confirmBox(root)?.textContent).toContain("撤销全部 3 条授权？");
  await click(confirmCancel(root));
  expect(posts("/api/approvals/revoke-many")).toEqual([]);
  await click(root.querySelector('[data-act="revoke-all"]'));
  await click(confirmOk(root));
  expect(posts("/api/approvals/revoke-many").map((c) => c.body)).toEqual([{ ids: ["old-1", "old-2", "new-1"] }]);
  render(null, root);
});

test("策略：点「每次都问」/ 关掉手机一键放行 → 进草稿、行上标待应用、发 /api/settings/validate 带这两条 patch；高危档位只有两档", async () => {
  const root = await mountApprovals();
  calls.length = 0;
  await click(root.querySelector(".nx-set-policy [data-val='always-ask']"));
  const quick = root.querySelector<HTMLInputElement>(".nx-set-policy input[data-ptr='/approval/mobileQuickAllow']")!;
  await act(async () => { quick.click(); await sleep(400); });
  const { draft, discardDraft } = await import("./control-store.ts");
  expect([...draft.value.values()]).toEqual([{ op: "set", path: "/approval/highRisk", value: "always-ask" }, { op: "set", path: "/approval/mobileQuickAllow", value: false }]);
  expect(root.querySelector(".nx-set-policy [data-val='always-ask']")?.getAttribute("aria-checked")).toBe("true");
  expect(root.querySelectorAll(".nx-set-policy-row[data-dirty='true']").length).toBe(2);
  expect(posts("/api/settings/validate").at(-1)?.body).toEqual({ sourceDigest: "dg", patches: [{ op: "set", path: "/approval/highRisk", value: "always-ask" }, { op: "set", path: "/approval/mobileQuickAllow", value: false }] });
  expect(root.querySelectorAll(".nx-set-policy-row[data-field='/approval/highRisk'] [role='radio']").length).toBe(2);
  // 新会话默认权限：切到「需要审批（safe）」→ 进同一份草稿
  await click(root.querySelector(".nx-set-policy-row[data-field='/dispatch/defaults/permission'] [data-val='safe']"));
  expect(draft.value.get("/dispatch/defaults/permission")).toEqual({ op: "set", path: "/dispatch/defaults/permission", value: "safe" });
  // 预审超时：数字输入框，走同一份草稿；解析不了的输入退回当前值、不进草稿
  const sec = root.querySelector<HTMLInputElement>(".nx-set-policy input[data-ptr='/approval/precheck/timeoutSec']")!;
  await act(async () => { sec.value = "abc"; sec.dispatchEvent(new Event("change", { bubbles: true })); await sleep(10); });
  expect(draft.value.has("/approval/precheck/timeoutSec")).toBe(false);
  expect(sec.value).toBe("45");
  await act(async () => { sec.value = "90"; sec.dispatchEvent(new Event("change", { bubbles: true })); await sleep(10); });
  expect(draft.value.get("/approval/precheck/timeoutSec")).toEqual({ op: "set", path: "/approval/precheck/timeoutSec", value: 90 });
  await act(async () => { discardDraft(); await sleep(10); });
  render(null, root);
});
