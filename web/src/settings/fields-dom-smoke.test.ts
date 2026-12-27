// W8-B3 设置字段冒烟（happy-dom）：人话标签在前、pointer 退成次级 mono；字符串数组是芯片编辑器（回车加、粘贴逗号分隔自动拆、× 删、
// 退格删最后一个），未知结构保留只读；高风险是芯片。改了只进草稿（draft），保存与校验流程不变。
// 装法照同目录 gaps-dom-smoke.test.ts；verify.sh 在 web/ 下单独一个进程跑（文件名以 dom-smoke.test.ts 结尾）。
import { expect, test } from "bun:test";
import { useDomHarness } from "../../test/dom-harness.ts";

const meta = (risk = "low") => ({ editable: true, sensitive: false, restart: "paired-release", risk });
const SCHEMA = { version: 2, nodes: {
  notify: { type: "object", tier: "public", default: {}, children: { larkSkipSources: { type: "array", tier: "public", default: ["lark"], metadata: meta() } } },
  vault: { type: "object", tier: "public", default: {}, children: { workRemoteMatch: { type: "string", tier: "public", default: "", metadata: meta() } } },
  llm: { type: "object", tier: "public", default: {}, children: { claudeBin: { type: "string", tier: "public", default: "claude", metadata: meta("high") }, engine: { type: "string", tier: "public", default: "claude", metadata: meta() } } },
  providers: { type: "object", tier: "public", default: {}, children: { codex: { type: "object", tier: "public", default: {}, children: { command: { type: "array", tier: "public", default: ["codex"], metadata: meta("high") } } } } },
  support: { type: "object", tier: "public", default: {}, children: { excluded: { type: "array", tier: "public", default: [], metadata: meta() }, roles: { type: "array", tier: "public", default: [], metadata: meta() } } },
} };
const EFFECTIVE = { notify: { larkSkipSources: ["lark", "github"] }, vault: { workRemoteMatch: "" }, llm: { claudeBin: "claude", engine: "claude" }, support: { excluded: [{ project: "x" }], roles: [] }, providers: { codex: { command: ["codex", "-c", "a=1"] } } };
let validateReply: unknown = { valid: true, issues: [], normalizedPatches: [] };
let configPostCalls: unknown[] = [];

const { h, render, act, mount, until, sleep, pressKey, inputValue } = useDomHarness({
  url: "http://127.0.0.1:4517/?tab=settings&item=models",
  resetRouter: false,
  routes: {
    "/api/settings/schema": SCHEMA,
    "/api/settings/effective": { schemaVersion: 2, sourceDigest: "d", effective: EFFECTIVE, override: {}, provenance: {} },
    "/api/settings/operations/current": { operation: null },
    "/api/settings/validate": () => validateReply,
    "/api/config": ({ body }: { body: unknown }) => { configPostCalls.push(body); return { ok: true, restartRequired: false }; },
  },
});

const field = (root: Element, ptr: string) => [...root.querySelectorAll(".nx-set-field")].find((x) => x.querySelector(".nx-set-ptr")?.textContent === ptr) as HTMLElement;
const key = (el: Element, k: string) => pressKey(k, el, {}, 5);
const type = (el: Element, v: string) => inputValue(el, v, "input", 5);

test("标签是人话、pointer 在次级 mono；高风险是芯片；字符串数组是芯片编辑器，命令参数逐行编辑", async () => {
  const { ControlFields } = await import("./ControlFields.tsx");
  const { draft } = await import("./control-store.ts");
  const root = await mount(h(ControlFields, { roots: ["notify", "vault", "llm", "support", "providers"] }));
  await until(() => field(root, "/vault/workRemoteMatch"));
  // 单字段组也一律使用人话标签而非原始 pointer
  expect(field(root, "/vault/workRemoteMatch").querySelector("label")?.textContent).toBe("工作仓库远程地址匹配");
  const bin = field(root, "/llm/claudeBin");
  expect(bin.querySelector("label")?.textContent).toBe("Claude 命令路径高风险");
  expect(bin.querySelector(".nx-set-risk")?.textContent).toBe("高风险");
  expect(field(root, "/support/excluded").querySelector(".nx-set-issue")?.textContent).toContain("已保留原配置");
  // argv 不走芯片（有序、允许重复）
  expect(field(root, "/providers/codex/command").querySelector("textarea")).toBeNull();
  expect(field(root, "/providers/codex/command").querySelectorAll("input[type=password]")).toHaveLength(2);
  expect(field(root, "/providers/codex/command").querySelector(".nx-set-chipbox")).toBeNull();
  const skipSources = field(root, "/notify/larkSkipSources");
  expect(skipSources.querySelector("label")?.textContent).toBe("不发飞书的来源");
  expect(skipSources.querySelector("textarea")).toBeNull();
  expect([...skipSources.querySelectorAll(".nx-set-chip")].map((x) => x.firstChild?.textContent)).toEqual(["lark", "github"]);
  const input = skipSources.querySelector(".nx-set-chip-in")!;
  // 回车加一个
  await type(input, "heartbeat");
  await key(input, "Enter");
  expect(draft.value.get("/notify/larkSkipSources")).toEqual({ op: "set", path: "/notify/larkSkipSources", value: ["lark", "github", "heartbeat"] });
  // 带逗号的值是一项（glob 的花括号），重复项不去重
  const inp = () => field(root, "/notify/larkSkipSources").querySelector(".nx-set-chip-in")!;
  await type(inp(), "**/*.{pem,key}");
  await key(inp(), "Enter");
  await type(inp(), "github");
  await key(inp(), "Enter");
  expect((draft.value.get("/notify/larkSkipSources") as { value: string[] }).value).toEqual(["lark", "github", "heartbeat", "**/*.{pem,key}", "github"]);
  // × 删一个；空输入框按退格删最后一个
  await act(async () => { (field(root, "/notify/larkSkipSources").querySelector('[aria-label="删除 heartbeat"]') as HTMLElement).click(); await sleep(5); });
  await key(inp(), "Backspace");
  expect((draft.value.get("/notify/larkSkipSources") as { value: string[] }).value).toEqual(["lark", "github", "**/*.{pem,key}"]);
  // 可访问名是字段标签，提示走 aria-describedby
  const lab = document.getElementById(inp().getAttribute("aria-labelledby")!);
  expect(lab?.textContent).toBe("不发飞书的来源");
  expect(document.getElementById(inp().getAttribute("aria-describedby")!)?.textContent).toContain("回车添加一项");
  // 「撤销」照旧：草稿撤掉，回到生效值
  await act(async () => { ([...field(root, "/notify/larkSkipSources").querySelectorAll("button")].find((b) => b.textContent === "撤销") as HTMLElement).click(); await sleep(5); });
  expect(draft.value.has("/notify/larkSkipSources")).toBe(false);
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
      { op: "set", path: "/vault/workRemoteMatch", value: "corp.example" },
      { op: "set", path: "/llm/claudeBin", value: "/usr/local/bin/claude" },
    ],
    redactedDiff: [
      { path: "/vault/workRemoteMatch", before: "", after: "corp.example", risk: "low" },
      { path: "/llm/claudeBin", before: "claude", after: "/usr/local/bin/claude", risk: "high" },
    ],
    risk: { level: "high", confirmations: ["command-execution"] },
    restartRequired: false,
  };
  await loadControl(true);
  const root = await mount(h("div", {}, h(ApplyBar, {}), h(ConfirmHost, {}), h(TextDialog, {})));
  await act(async () => { setField("/vault/workRemoteMatch", "corp.example"); await sleep(360); });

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
  expect(diffs[0]!.querySelector(".nx-set-diff-path")?.textContent).toBe("/vault/workRemoteMatch");
  expect(diffs[0]!.textContent).not.toContain("· low");
  expect(diffs[0]!.querySelector(".nx-set-risk")).toBeNull();
  expect(diffs[0]!.querySelector(".nx-set-diff-old")?.textContent).toBe("（空）");
  expect(diffs[0]!.querySelector(".nx-set-diff-old")?.getAttribute("data-empty")).toBe("true");
  expect(diffs[0]!.querySelector(".nx-set-diff-new")?.textContent).toBe("corp.example");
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
