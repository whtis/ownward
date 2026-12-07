// W8-B3 设置字段冒烟（happy-dom）：人话标签在前、pointer 退成次级 mono；字符串数组是芯片编辑器（回车加、粘贴逗号分隔自动拆、× 删、
// 退格删最后一个），对象数组仍是 JSON 文本框；高风险是芯片。改了只进草稿（draft），保存与校验流程不变。
// 装法照同目录 gaps-dom-smoke.test.ts；verify.sh 在 web/ 下单独一个进程跑（文件名以 dom-smoke.test.ts 结尾）。
import { afterAll, beforeAll, expect, test } from "bun:test";
import { Window } from "happy-dom";

const win = new Window({ url: "http://127.0.0.1:4517/?tab=settings&item=models" });
const g = globalThis as any;
const KEYS = ["window", "document", "navigator", "location", "history", "localStorage", "sessionStorage", "HTMLElement", "HTMLTextAreaElement", "HTMLInputElement", "HTMLSelectElement", "HTMLDialogElement",
  "Element", "Node", "Text", "Event", "KeyboardEvent", "MouseEvent", "CustomEvent", "ClipboardEvent", "DataTransfer", "matchMedia", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame", "addEventListener", "removeEventListener", "dispatchEvent", "DocumentFragment", "SVGElement"];
const saved: Record<string, unknown> = {};
let h: any, render: any, act: any;
const meta = (risk = "low") => ({ editable: true, sensitive: false, restart: "paired-release", risk });
const SCHEMA = { version: 2, nodes: {
  chat: { type: "object", tier: "public", default: {}, children: {
    providers: { type: "object", tier: "public", default: {}, children: { claude: { type: "array", tier: "public", default: ["sonnet", "opus"], metadata: meta() } } },
    codexEffort: { type: "string", tier: "public", default: "", metadata: meta() },
  } },
  llm: { type: "object", tier: "public", default: {}, children: { claudeBin: { type: "string", tier: "public", default: "claude", metadata: meta("high") }, engine: { type: "string", tier: "public", default: "claude", metadata: meta() } } },
  providers: { type: "object", tier: "public", default: {}, children: { codex: { type: "object", tier: "public", default: {}, children: { command: { type: "array", tier: "public", default: ["codex"], metadata: meta("high") } } } } },
  support: { type: "object", tier: "public", default: {}, children: { excluded: { type: "array", tier: "public", default: [], metadata: meta() }, roles: { type: "array", tier: "public", default: [], metadata: meta() } } },
} };
const EFFECTIVE = { chat: { providers: { claude: ["sonnet", "opus"] }, codexEffort: "low" }, llm: { claudeBin: "claude", engine: "claude" }, support: { excluded: [{ project: "x" }], roles: [] }, providers: { codex: { command: ["codex", "-c", "a=1"] } } };
let validateReply: unknown = { valid: true, issues: [], normalizedPatches: [] };
let configPostCalls: unknown[] = [];
const reply = (url: string, init?: RequestInit): unknown => {
  if (url === "/api/settings/schema") return SCHEMA;
  if (url === "/api/settings/effective") return { schemaVersion: 2, sourceDigest: "d", effective: EFFECTIVE, override: {}, provenance: {} };
  if (url === "/api/settings/operations/current") return { operation: null };
  if (url === "/api/settings/validate") return validateReply;
  if (url === "/api/config") { configPostCalls.push(init?.body ? JSON.parse(String(init.body)) : null); return { ok: true, restartRequired: false }; }
  return { ok: true };
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

beforeAll(async () => {
  for (const k of KEYS) { saved[k] = g[k]; const v = (win as any)[k]; g[k] = typeof v === "function" && /^[a-z]/.test(k) ? v.bind(win) : v; }
  saved.fetch = g.fetch;
  g.fetch = async (url: string, init?: RequestInit) => new Response(JSON.stringify(reply(String(url).split("?")[0]!, init)), { status: 200 });
  ({ h, render } = await import("preact"));
  ({ act } = await import("preact/test-utils"));
});
afterAll(() => { for (const k of Object.keys(saved)) g[k] = saved[k]; win.close(); });

const mount = async (node: unknown) => { const root = document.createElement("div"); document.body.appendChild(root); await act(() => render(node, root)); return root; };
const field = (root: Element, ptr: string) => [...root.querySelectorAll(".nx-set-field")].find((x) => x.querySelector(".nx-set-ptr")?.textContent === ptr) as HTMLElement;
const key = async (el: Element, k: string) => { await act(async () => { el.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true })); await sleep(5); }); };
const type = async (el: Element, v: string) => { const i = el as HTMLInputElement; await act(async () => { i.value = v; i.dispatchEvent(new Event("input", { bubbles: true })); await sleep(5); }); };

test("标签是人话、pointer 在次级 mono；高风险是芯片；字符串数组是芯片编辑器，对象数组留 JSON 文本框", async () => {
  const { ControlFields } = await import("./ControlFields.tsx");
  const { draft } = await import("./control-store.ts");
  const root = await mount(h(ControlFields, { roots: ["chat", "llm", "support", "providers"] }));
  await act(async () => { await sleep(40); });
  // 单字段组以前把 pointer 本身当标签（/chat/codexEffort），现在一律人话
  expect(field(root, "/chat/codexEffort").querySelector("label")?.textContent).toBe("对话 Codex 思考深度");
  const bin = field(root, "/llm/claudeBin");
  expect(bin.querySelector("label")?.textContent).toBe("Claude 命令路径高风险");
  expect(bin.querySelector(".nx-set-risk")?.textContent).toBe("高风险");
  expect(field(root, "/support/excluded").querySelector("textarea")).toBeTruthy();
  // argv 不走芯片（有序、允许重复）
  expect(field(root, "/providers/codex/command").querySelector("textarea")).toBeTruthy();
  expect(field(root, "/providers/codex/command").querySelector(".nx-set-chipbox")).toBeNull();
  const models = field(root, "/chat/providers/claude");
  expect(models.querySelector("label")?.textContent).toBe("Claude 可选模型");
  expect(models.querySelector("textarea")).toBeNull();
  expect([...models.querySelectorAll(".nx-set-chip")].map((x) => x.firstChild?.textContent)).toEqual(["sonnet", "opus"]);
  const input = models.querySelector(".nx-set-chip-in")!;
  // 回车加一个
  await type(input, "haiku");
  await key(input, "Enter");
  expect(draft.value.get("/chat/providers/claude")).toEqual({ op: "set", path: "/chat/providers/claude", value: ["sonnet", "opus", "haiku"] });
  // 带逗号的值是一项（glob 的花括号），重复项不去重
  const inp = () => field(root, "/chat/providers/claude").querySelector(".nx-set-chip-in")!;
  await type(inp(), "**/*.{pem,key}");
  await key(inp(), "Enter");
  await type(inp(), "opus");
  await key(inp(), "Enter");
  expect((draft.value.get("/chat/providers/claude") as { value: string[] }).value).toEqual(["sonnet", "opus", "haiku", "**/*.{pem,key}", "opus"]);
  // × 删一个；空输入框按退格删最后一个
  await act(async () => { (field(root, "/chat/providers/claude").querySelector('[aria-label="删除 haiku"]') as HTMLElement).click(); await sleep(5); });
  await key(inp(), "Backspace");
  expect((draft.value.get("/chat/providers/claude") as { value: string[] }).value).toEqual(["sonnet", "opus", "**/*.{pem,key}"]);
  // 可访问名是字段标签，提示走 aria-describedby
  const lab = document.getElementById(inp().getAttribute("aria-labelledby")!);
  expect(lab?.textContent).toBe("Claude 可选模型");
  expect(document.getElementById(inp().getAttribute("aria-describedby")!)?.textContent).toContain("回车添加一项");
  // 「撤销」照旧：草稿撤掉，回到生效值
  await act(async () => { ([...field(root, "/chat/providers/claude").querySelectorAll("button")].find((b) => b.textContent === "撤销") as HTMLElement).click(); await sleep(5); });
  expect(draft.value.has("/chat/providers/claude")).toBe(false);
  render(null, root);
});

test("配置审阅弹窗 + ConfirmHost + TextDialog：打开后焦点落在 dialog 容器本身、空旧值显式标出、低风险不混拼 · low、文案自然无「无需弹窗」", async () => {
  const { ApplyBar } = await import("./ControlFields.tsx");
  const { ConfirmHost, askConfirm } = await import("./Confirm.tsx");
  const { TextDialog, showText } = await import("../work/TextDialog.tsx");
  const { discardDraft, loadControl, setField } = await import("./control-store.ts");
  discardDraft();
  configPostCalls = [];
  validateReply = {
    valid: true,
    issues: [],
    normalizedPatches: [
      { op: "set", path: "/chat/codexEffort", value: "high" },
      { op: "set", path: "/llm/claudeBin", value: "/usr/local/bin/claude" },
    ],
    redactedDiff: [
      { path: "/chat/codexEffort", before: "", after: "high", risk: "low" },
      { path: "/llm/claudeBin", before: "claude", after: "/usr/local/bin/claude", risk: "high" },
    ],
    risk: { level: "high", confirmations: ["command-execution"] },
    restartRequired: false,
  };
  await loadControl(true);
  const root = await mount(h("div", {}, h(ApplyBar, {}), h(ConfirmHost, {}), h(TextDialog, {})));
  await act(async () => { setField("/chat/codexEffort", "high"); await sleep(360); });

  // 点「审阅并应用」打开审阅弹窗
  const reviewBtn = [...root.querySelectorAll(".nx-set-apply button")].find((b) => b.textContent?.trim() === "审阅并应用") as HTMLButtonElement;
  expect(reviewBtn).toBeTruthy();
  expect(reviewBtn.disabled).toBe(false);
  await act(async () => { reviewBtn.click(); await sleep(20); });

  const dlg = root.querySelector("dialog.nx-set-review") as HTMLDialogElement;
  expect(dlg).toBeTruthy();
  expect(dlg.open).toBe(true);
  // 焦点落在 dialog 容器本身，而不是关闭按钮上（避免打开瞬间关闭键套蓝框）
  expect(document.activeElement).toBe(dlg);
  expect(dlg.querySelector(".nx-dialog-x")).toBeTruthy();
  // 标题与变更明细层次清晰：低风险不拼 · low，空旧值显式标出「（空）」，高风险带芯片
  const diffs = [...dlg.querySelectorAll(".nx-set-diff")];
  expect(diffs.length).toBe(2);
  expect(diffs[0]!.querySelector(".nx-set-diff-path")?.textContent).toBe("/chat/codexEffort");
  expect(diffs[0]!.textContent).not.toContain("· low");
  expect(diffs[0]!.querySelector(".nx-set-risk")).toBeNull();
  expect(diffs[0]!.querySelector(".nx-set-diff-old")?.textContent).toBe("（空）");
  expect(diffs[0]!.querySelector(".nx-set-diff-old")?.getAttribute("data-empty")).toBe("true");
  expect(diffs[0]!.querySelector(".nx-set-diff-new")?.textContent).toBe("high");
  expect(diffs[1]!.querySelector(".nx-set-risk")?.textContent).toBe("高风险");
  expect(diffs[1]!.querySelector(".nx-set-diff-old")?.textContent).toBe("claude");
  expect(diffs[1]!.querySelector(".nx-set-diff-new")?.textContent).toBe("/usr/local/bin/claude");
  // 文案自然，不再出现「无需弹窗」
  const note = dlg.querySelector(".nx-set-review-note")?.textContent || "";
  expect(note).toContain("实时生效");
  expect(note).not.toContain("无需弹窗");
  // 未勾选高风险确认时阻止提交并报错；勾选后正常提交
  const saveBtn = dlg.querySelector(".nx-dialog-foot .nx-btn.primary") as HTMLButtonElement;
  await act(async () => { saveBtn.click(); await sleep(15); });
  expect(configPostCalls.length).toBe(0);
  expect(dlg.querySelector(".nx-set-issue")?.textContent).toContain("请逐项确认");
  const cb = dlg.querySelector('.nx-set-confirms input[type="checkbox"]') as HTMLInputElement;
  expect(dlg.querySelector(".nx-set-confirms")?.textContent).toContain("修改外部命令或启动参数");
  await act(async () => { cb.checked = true; cb.dispatchEvent(new Event("change", { bubbles: true })); await sleep(10); });
  await act(async () => { saveBtn.click(); await sleep(30); });
  expect(configPostCalls.length).toBe(1);
  expect(dlg.open).toBe(false);

  // ConfirmHost：焦点落在 dialog 容器本身，支持头部关闭键与取消
  let confirmed: boolean | null = null;
  await act(async () => { void askConfirm({ title: "确认清理？", body: "仅清理空闲目录", ok: "清理" }).then((v) => { confirmed = v; }); await sleep(15); });
  const cdlg = root.querySelector("dialog.nx-set-confirm") as HTMLDialogElement;
  expect(cdlg.open).toBe(true);
  expect(document.activeElement).toBe(cdlg);
  await act(async () => { (cdlg.querySelector(".nx-dialog-x") as HTMLElement).click(); await sleep(15); });
  expect(confirmed).toBe(false);
  expect(cdlg.open).toBe(false);

  // TextDialog：焦点落在 dialog 容器本身，点头部关闭键关闭
  await act(async () => { showText("调度详情", "line 1\nline 2"); await sleep(15); });
  const tdlg = root.querySelector("dialog.nx-dialog:not(.nx-set-review):not(.nx-set-confirm)") as HTMLDialogElement;
  expect(tdlg.open).toBe(true);
  expect(document.activeElement).toBe(tdlg);
  expect(tdlg.querySelector(".nx-dialog-body")?.textContent).toContain("line 1");
  await act(async () => { (tdlg.querySelector(".nx-dialog-x") as HTMLElement).click(); await sleep(15); });
  expect(tdlg.open).toBe(false);

  discardDraft();
  render(null, root);
});
