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
const reply = (url: string): unknown => {
  if (url === "/api/settings/schema") return SCHEMA;
  if (url === "/api/settings/effective") return { schemaVersion: 2, sourceDigest: "d", effective: EFFECTIVE, override: {}, provenance: {} };
  if (url === "/api/settings/operations/current") return { operation: null };
  if (url === "/api/settings/validate") return { valid: true, issues: [], normalizedPatches: [] };
  return { ok: true };
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

beforeAll(async () => {
  for (const k of KEYS) { saved[k] = g[k]; const v = (win as any)[k]; g[k] = typeof v === "function" && /^[a-z]/.test(k) ? v.bind(win) : v; }
  saved.fetch = g.fetch;
  g.fetch = async (url: string) => new Response(JSON.stringify(reply(String(url).split("?")[0]!)), { status: 200 });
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
