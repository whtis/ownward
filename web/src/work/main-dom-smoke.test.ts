// W6 C 块冒烟（happy-dom）：主区头卡两种形态（有结论 → 汇报卡；在跑 / 等你 → 进行中卡）、对话里没有审批卡（坞接管）、
// 坞里有东西时输入框降级、面板四页签与过程页 ⚠ 计数、改动页「评论这一行」把 `> 文件:行` 引进输入框、⌘⇧4 切检查页、✕ 关面板写 drawer=off。
// 往 globalThis 装整套 DOM：verify.sh 按 *dom-smoke.test.ts 单独一个 bun 进程跑。
import { expect, test } from "bun:test";
import { jsonRes, useDomHarness } from "../../test/dom-harness.ts";

const g = globalThis as any;
const replies: Record<string, { status: number; body: unknown }> = {};

const { h, render, act, click: rawClick, until, sleep, calls } = useDomHarness({
  url: "http://127.0.0.1:4517/?tab=work",
  defaultReply: { ok: true, items: [], columns: { "needs-you": 0, running: 0, done: 0 }, generatedAt: "" },
  fetch: ({ url, path }) => {
    const r = replies[url] || replies[path];   // 完整地址优先（?turn= 的单轮 diff 与任务 diff 同一路径）
    return r ? jsonRes(r.body, r.status) : undefined;
  },
});

const flush = () => sleep(30);
const click = (el: Element | null) => rawClick(el, 30);
/** 头部单行顶栏「过程与改动」按钮：直接切换右侧面板 */
const openProcessFromMenu = async (root: Element) => {
  await click(root.querySelector(".nx-head-tools [data-act='toggle-drawer']"));
};
const mount = () => { const root = document.createElement("div"); document.body.appendChild(root); return root; };
const ts = (i: number) => new Date(Date.UTC(2026, 10, 4, 8, 0, i)).toISOString();
const item = (id: string, column: string, o: Record<string, unknown> = {}) => ({
  id, kind: "task", title: `标题 ${id}`, who: { roleName: "Owner", project: "p2-sandbox" }, column, reason: "", pending: 0, nodes: [],
  conclusion: "", lastAt: Date.now() - 60_000, startedAt: ts(0), links: { sessionId: id }, seen: false, fresh: false, acts: [], ...o,
});
const taskOf = (id: string, o: Record<string, unknown> = {}) => ({ id, title: `标题 ${id}`, task: `标题 ${id}`, roleName: "Owner", roleId: "own", project: "p2-sandbox", projectDir: "/ws/p", branch: `ownward/${id}`, kind: "task", status: "exited", exitCode: 0, startedAt: ts(0), endedAt: ts(60), pending: 0, turn: "idle", final: "", ...o });
const devOf = (messages: unknown[], o: Record<string, unknown> = {}) => ({ messages, turn: "idle", control: "ownward", backend: "claude", providerId: "claude", model: "sonnet", pending: [], queued: [], ctxTokens: 40_000, ctxWindow: 1_000_000, approvalMode: "ask", operability: "active", ...o });
const DIFF = `diff --git a/src/sum.ts b/src/sum.ts\n--- a/src/sum.ts\n+++ b/src/sum.ts\n@@ -1,3 +1,7 @@\n export function sum(a: number, b: number) {\n   return a + b;\n }\n+\n+export function multiply(a: number, b: number) {\n+  return a * b;\n+}\n`;

async function open(id: string, it: Record<string, unknown>, task: Record<string, unknown> | null, dev: Record<string, unknown>, routeExtra: Record<string, unknown>, drawerOverlay = false) {
  const { workItems } = await import("../state/work.ts");
  const { detail } = await import("../state/selected.ts");
  const { session } = await import("../state/session.ts");
  const { navigate } = await import("../router.ts");
  const { Item } = await import("./Item.tsx");
  workItems.value = { items: [it] as any, columns: { "needs-you": it.column === "needs-you" ? 1 : 0, running: 0, done: 0 }, generatedAt: "" };
  detail.value = { id, data: { ok: true, item: task as any, card: it as any }, error: "", loading: false };
  session.value = { id, dev: dev as any, error: "", loadedAt: Date.now() };
  navigate({ tab: "work", item: id, ...routeExtra });
  const root = mount();
  await act(async () => { render(h(Item, { key: id, item: it, drawerOverlay }), root); await flush(); });
  return root;
}

test("任务最终回答：列表和段落中的本地链接只显示标题，点击打开对应的文件分栏", async () => {
  const { sidePaneState, closeAllSideTabs } = await import("../side-pane/signals.ts");
  const base = "/Users/dev/workspace/demo/pipeline";
  const links = [
    ["公众号填稿插件", base + "/wechat-extension"],
    ["安装到手机.command", base + "/android-handoff/安装到手机.command"],
    ["完整安装及使用说明", base + "/docs/draft-desk.md"],
  ];
  const [folder, script, docs] = links.map(([label, path]) => `[${label}](${path})`);
  const answer = `- 首次加载 ${folder}。\n- 新建空白图文。\n\n运行一次 ${script}。\n\n${docs}`;
  const msgs = [
    { role: "user", text: "如何使用？", ts: ts(0) },
    { role: "tool", name: "Read", text: "说明", ts: ts(1) },
    { role: "assistant", text: answer, ts: ts(2) },
  ];
  const id = "local-links";
  const root = await open(id, item(id, "done"), taskOf(id, { final: answer }), devOf(msgs), { drawer: "off" });
  try {
    const msg = root.querySelector(".nx-chat .nx-msg[data-role='assistant'] .nx-doc")!;
    expect(msg.querySelector("li")?.textContent).toBe("首次加载 公众号填稿插件。");
    expect([...msg.querySelectorAll(".md-p")].map(p => p.textContent)).toEqual(["运行一次 安装到手机.command。", "完整安装及使用说明"]);
    const buttons = [...msg.querySelectorAll("button.nx-local-file")];
    expect(buttons.map(b => [b.textContent, b.getAttribute("data-local-file")])).toEqual(links);
    expect(msg.querySelector("a, [data-file-purpose]")).toBeNull();
    for (const [i, button] of buttons.entries()) {
      await click(button.querySelector(".nx-lf-name"));
      const pane = sidePaneState.value;
      expect(pane.open).toBe(true);
      expect(pane.tabs.find(tab => tab.id === pane.activeId)).toMatchObject({ kind: "file", title: links[i][0], path: links[i][1], output: false });
    }
  } finally {
    render(null, root);
    closeAllSideTabs();
  }
});

test("有结论：标题用 headline、原话作副标题、芯片行；汇报卡头行 ✓ 可发布 + 指标 + 流水线一行；对话里没有审批卡；「看改动」开面板改动页", async () => {
  replies["/api/dev/repo"] = { status: 200, body: { branch: "ownward/t1", dirty: 0, ahead: 1, behind: 0, statusShort: "", diffStat: " 2 files changed, 31 insertions(+), 2 deletions(-)", recentLog: "", isWorktree: true, gitOk: true, upstream: true, pr: null } };
  replies["/api/dev/repo/diff"] = { status: 200, body: { ok: true, text: DIFF } };
  const msgs = [
    { role: "user", text: "给 sum.ts 加一个 multiply(a, b) 函数，返回两数之积，并在 sum.test.ts 里补上测试。", ts: ts(0) },
    { role: "tool", name: "Edit", text: "src/sum.ts\n+ export function multiply", ts: ts(1) },
    { role: "tool", name: "Bash", text: "./verify.sh", ts: ts(2), verify: { label: "verify", scope: "verify", ok: true } },
    { role: "assistant", text: "加好了，测试通过。", ts: ts(13) },
  ];
  const it = item("t1", "done", { headline: "给 sum.ts 加 multiply", title: "给 sum.ts 加一个 multiply(a, b) 函数，返回两数之积，并在 sum.test.ts 里补上测试。", conclusion: "sum.ts 新增 multiply(a, b)，签名和导出方式与已有的 sum 一致。", acts: ["seen"], family: { key: "fam:t1", count: 3, ids: ["t1", "t0", "t9"], latest: true },
    nodes: [{ label: "判断", state: "done" }, { label: "办理", state: "done" }] });
  const task = taskOf("t1", { final: "sum.ts 新增 multiply(a, b)，签名和导出方式与已有的 sum 一致。" });
  const root = await open("t1", it, task, devOf(msgs), { drawer: "off" });
  expect(root.querySelector(".nx-head-title")?.textContent).toContain("给 sum.ts 加 multiply");
  expect(root.querySelector(".nx-head-title")?.getAttribute("title")).toContain("原话：给 sum.ts 加一个 multiply(a, b) 函数，返回两数之积，并在 sum.test.ts 里补上测试。");
  expect(root.querySelector(".nx-head-fam")?.textContent).toContain("×3");
  expect(root.querySelector(".nx-head-proj")?.textContent).toContain("p2-sandbox");
  expect(root.querySelector(".nx-head-sub")).toBeNull();          // 单行顶栏不再堆副标题与冗余芯片行
  expect(root.querySelector(".nx-head-chips")).toBeNull();
  expect(root.querySelector(".nx-view-tab")).toBeNull();          // 三页签没了
  expect(root.querySelector(".nx-drawer")).toBeNull();            // drawer=off：面板关着
  expect(root.querySelector(".nx-report-outcome")?.textContent).toBe("✓ 已答");
  expect(root.querySelector(".nx-report-head")?.textContent).toContain("verify 通过");
  expect(root.querySelector(".nx-report-body")?.textContent).toContain("sum.ts 新增 multiply(a, b)");
  await act(flush);
  expect(root.querySelector(".nx-metric .nx-ds")?.textContent).toBe("2 个文件 +31 −2");
  expect([...root.querySelectorAll(".nx-metric b")].map((x) => x.textContent)).toEqual(["未开"]);
  expect(root.querySelector(".nx-pl-line")?.textContent).toContain("✓ 判断›✓ 办理");
  // 有结论、没在跑：主区也从最新消息开始（W8-F2 撤了 W7 的 start=top；贴底与「↓ 最新」见 follow-dom-smoke）；汇报卡仍是滚动区第一块，Home / 上翻回到它
  const chat = root.querySelector(".nx-chat") as HTMLElement;
  expect(chat.hasAttribute("data-start")).toBe(false);
  expect(chat.hasAttribute("data-follow")).toBe(true);
  expect(chat.firstElementChild?.firstElementChild?.classList.contains("nx-report")).toBe(true);   // 主区第一块就是汇报卡
  expect(root.querySelectorAll(".nx-decision").length).toBe(0);   // 对话里不再渲染审批卡
  expect(root.querySelector(".nx-msg[data-role='user'] .nx-cv-av.me")?.textContent).toBe("我");
  expect(root.querySelector(".nx-proc-entry")?.textContent).toContain("工具记录 2 条");
  expect(root.querySelector(".nx-proc-entry")?.textContent).toContain("✓ verify");
  expect(root.querySelector(".nx-composer-bar .nx-ctx")?.textContent).toBe("上下文 40k · 4%");
  expect(root.querySelector(".nx-composer-quota")?.getAttribute("aria-label")).toContain("Claude");
  // 看改动 → 面板改动页
  await click([...root.querySelectorAll(".nx-act")].find((b) => b.textContent === "看改动") || null);
  expect(location.search).toContain("drawer=changes");
  expect(root.querySelector(".nx-ptab[aria-selected='true']")?.textContent).toContain("改动");
  await act(flush); await act(flush);
  expect(root.querySelector(".nx-file-p")?.textContent).toBe("src/sum.ts");
  // 标记已读（顶部常驻 ✓ 标为已读 + 汇报卡内按钮均可调用 /api/work/items/seen）
  calls.length = 0;
  await click(root.querySelector(".nx-head-tools [data-act='head-seen']"));
  expect(calls.some((c) => /seen/.test(c.url) && JSON.stringify(c.body || {}).includes("t1"))).toBe(true);
  calls.length = 0;
  await click([...root.querySelectorAll(".nx-report-acts .nx-btn")].find((b) => b.textContent === "标记已读") || null);
  expect(calls.some((c) => /seen/.test(c.url) && JSON.stringify(c.body || {}).includes("t1"))).toBe(true);
  // 每轮「过程 ›」仍在：点了开面板过程页并定位到这一轮
  await click(root.querySelector(".nx-proc-entry"));
  expect(location.search).toContain("drawer=process");
  expect(location.search).toContain("turn=0");
  expect(root.querySelector(".nx-ptab[aria-selected='true']")?.textContent).toContain("过程");
  render(null, root);
});

test("不走流水线的任务：汇报卡只放答复第一段 +「看完整答复 ↓」，全文只在对话里一份；点了滚到那条回复（W17）", async () => {
  replies["/api/dev/repo"] = { status: 200, body: { branch: "ownward/t7", dirty: 0, ahead: 0, behind: 0, statusShort: "", diffStat: "", recentLog: "", isWorktree: true, gitOk: true, upstream: true, pr: null } };
  const answer = "现状摸清了。结论先说：不要在客户档案 workflow 里直接起子流程。\n\n## 现状关键事实\n\n- 通话关联没进规则引擎";
  const msgs = [{ role: "user", text: "如果加上同步更新岗位文档的能力，应该怎么做", ts: ts(0) }, { role: "tool", name: "Read", text: "a.go", ts: ts(1) }, { role: "assistant", text: answer, ts: ts(9) }];
  const it = item("t7", "done", { conclusion: "现状摸清了。", acts: ["seen"] });
  const P = (window as any).HTMLElement.prototype, orig = P.scrollIntoView, landed: string[] = [];
  P.scrollIntoView = function (this: HTMLElement, o: any) { landed.push(`${this.className}|${o?.block}`); };
  const root = await open("t7", it, taskOf("t7", { final: answer }), devOf(msgs), { drawer: "off" });
  P.scrollIntoView = orig;
  // W18：打开时已经做完 → 不贴底，停在最后一条答复的开头（happy-dom 不排版、clientHeight 0，卡和答复「不在一屏」，落到答复）
  expect(landed).toEqual(["nx-msg|start"]);
  const card = root.querySelector(".nx-report") as HTMLElement;
  expect(card.querySelector(".nx-report-lead")?.textContent).toContain("结论先说：不要在客户档案 workflow 里直接起子流程。");
  expect(card.textContent).not.toContain("现状关键事实");
  expect(root.querySelectorAll(".nx-msg[data-role='assistant']").length).toBe(1);
  expect(root.querySelector(".nx-msg[data-role='assistant']")?.textContent).toContain("现状关键事实");
  const target = root.querySelector(".nx-msg[data-role='assistant']") as HTMLElement;
  let scrolled = false; target.scrollIntoView = () => { scrolled = true; };
  await click(card.querySelector(".nx-report-full"));
  expect(scrolled).toBe(true);
  render(null, root);
});

test("多轮助手交付物点开本地文件面板，用户附件与工具日志不会成为交付物", async () => {
  const { sidePaneState, closeAllSideTabs } = await import("../side-pane/signals.ts");
  const { htmlToMd } = await import("../share/text.ts");
  const output = (path: string) => `:codex-file-citation{path="${path}" purpose="output"}`;
  const doc = "/Users/dev/Documents/文档 (2).docx", pdf = "/Users/dev/Documents/文档 & 摘要.pdf";
  const answer = "**PDF**\n" + output(pdf);
  const msgs = [
    { role: "user", text: output("/tmp/example.txt") + "\n\n[附件]\n- /tmp/input.docx (12KB)", ts: ts(0) },
    { role: "assistant", text: output(doc), ts: ts(1) },
    { role: "user", text: "请导出 PDF", ts: ts(2) },
    { role: "tool", name: "Bash", text: output("/tmp/draft.docx"), ts: ts(3) },
    { role: "assistant", text: answer, ts: ts(4) },
  ];
  const root = await open("outputs", item("outputs", "done"), taskOf("outputs", { final: answer }),
    devOf(msgs, { providerId: "codex" }), { drawer: "process" });
  try {
    const buttons = [...root.querySelectorAll('.nx-msg button[data-file-purpose="output"]')];
    expect(buttons.map(b => b.getAttribute("data-local-file"))).toEqual([doc, pdf]);
    expect(root.querySelector(".nx-file-card-name")?.textContent).toBe("input.docx");
    expect(root.querySelector('.nx-drawer [data-file-purpose="output"]')).toBeNull();
    expect(buttons[1].textContent).toContain("交付文件");
    expect(htmlToMd(buttons[1])).toBe("`文档 & 摘要.pdf`");
    await click(buttons[1].querySelector(".nx-lf-name"));
    expect(sidePaneState.value.tabs.at(-1)).toMatchObject({ kind: "file", path: pdf, output: true, title: "文档 & 摘要.pdf" });
    expect(calls.some(c => c.path.startsWith("/api/library/files") && c.method === "POST")).toBe(false);
  } finally {
    closeAllSideTabs();
    render(null, root);
  }
});

test("在跑 + 等你：进行中卡（◐ 已暂停等你批准 · 进度行 · 这一轮在做）；坞渲染第一条请求；输入框降级", async () => {
  const { pendingDecisions } = await import("../state/decisions.ts");
  const decision = { id: "t2:r1", taskId: "t2", sessionId: "t2", requestId: "r1", kind: "bash", subject: { toolName: "Bash", command: "bun test src/sum.test.ts", brief: "Bash: bun test" }, policy: { verdict: "ask", why: "跑回归测试" }, state: "pending", requestedAt: ts(5), rememberLimit: "session" };
  replies["/api/decisions"] = { status: 200, body: [decision] };
  pendingDecisions.value = [decision as any];
  const msgs = [
    { role: "user", text: "第一轮", ts: ts(0) }, { role: "assistant", text: "第一轮交付了 A", ts: ts(1) },
    { role: "user", text: "接着补测试", ts: ts(2) }, { role: "tool", name: "Read", text: "src/sum.ts", ts: ts(3) }, { role: "tool", name: "Edit", text: "src/sum.test.ts", ts: ts(4) },
  ];
  const pending = [{ requestId: "r1", decisionId: "t2:r1", kind: "bash", toolName: "Bash", brief: "Bash: bun test", input: { command: "bun test src/sum.test.ts" }, policy: { verdict: "ask", why: "跑回归测试" }, rememberLimit: "session", remember: { kind: "bash", pattern: "bun test", risky: false } }];
  const it = item("t2", "needs-you", { reason: "待批准", pending: 1, nodes: [{ stage: "plan", label: "计划", state: "done" }, { stage: "implement", label: "实现", state: "running" }, { stage: "test", label: "测试", state: "pending" }] });
  const P2 = (window as any).HTMLElement.prototype, orig2 = P2.scrollIntoView; let anchored = 0;
  P2.scrollIntoView = function () { anchored++; };
  const root = await open("t2", it, taskOf("t2", { status: "running", turn: "running", endedAt: "" }), devOf(msgs, { turn: "running", pending, plan: [{ text: "补测试", status: "in_progress" }] }), { drawer: "off" });
  P2.scrollIntoView = orig2;
  expect(anchored).toBe(0);   // W18：在跑 / 等你的照旧贴底，不定位到答复
  expect(root.querySelector(".nx-running .nx-run-state")?.textContent).toBe("已暂停，等你批准");
  expect(root.querySelector(".nx-running")?.getAttribute("data-state")).toBe("ask");
  expect(root.querySelector(".nx-report-head")?.textContent).toContain("第 2 轮 · 工具记录 2 条");
  expect([...root.querySelectorAll(".nx-steps .nx-step")].map((x) => x.textContent)).toEqual(["✓ 计划", "● 实现", "○ 测试"]);
  expect(root.querySelector(".nx-running-text")?.textContent).toBe("上一轮交付：第一轮交付了 A 这一轮在做：补测试");
  expect(root.querySelector(".nx-report-outcome")).toBeNull();   // 不是汇报卡
  expect(root.querySelector(".nx-chat")?.hasAttribute("data-follow")).toBe(true);   // 在跑 / 等你：同样贴底跟随
  // 坞：对话里没有卡，坞里有一张（带 policy.why 与命令原文）
  expect(root.querySelectorAll(".nx-chat .nx-decision").length).toBe(0);
  expect(root.querySelector(".nx-dock .nx-dock-cmd")?.textContent).toBe("$ bun test src/sum.test.ts");
  const why = root.querySelector(".nx-dock .nx-dock-why")?.textContent || "";   // D 的坞：「为什么问你：策略判「问」：<理由>；记住哪类；高危限制」
  expect(why.startsWith("为什么问你：")).toBe(true);
  expect(why).toContain("跑回归测试");
  // 输入框降级
  const ta = root.querySelector("textarea.nx-input") as HTMLTextAreaElement;
  expect(ta.disabled).toBe(true);
  expect(ta.placeholder).toBe("先处理上面的请求，再追问…");
  expect(root.querySelector(".nx-composer")?.getAttribute("data-docked")).toBe("true");
  expect((root.querySelector(".nx-send") as HTMLButtonElement).disabled).toBe(true);
  // 对话尾巴：在跑的入口
  expect(root.querySelector(".nx-proc-entry.nx-live")?.textContent).toContain("已暂停，等你处理");
  pendingDecisions.value = [];
  render(null, root);
});

test("面板：四页签、过程 ⚠ 计数与失败行展开、改动页 diffstat 尾随 + 「评论这一行」插引用、本轮范围、⌘⇧4 切检查页、✕ 写 drawer=off", async () => {
  replies["/api/dev/repo"] = { status: 200, body: { branch: "ownward/t3", dirty: 1, ahead: 0, behind: 0, statusShort: " M src/sum.ts", diffStat: " 1 file changed, 4 insertions(+)", recentLog: "", isWorktree: true, gitOk: true, upstream: true, pr: null } };
  replies["/api/dev/repo/diff"] = { status: 200, body: { ok: true, text: DIFF } };
  const msgs = [
    { role: "user", text: "加 multiply", ts: ts(0) },
    { role: "tool", name: "Edit", text: "src/sum.ts", ts: ts(1) },
    { role: "tool", name: "⚠️ 出错", text: "bun test\nerror: 1 fail", ts: ts(2) },
    { role: "assistant", text: "测试没过，我再看看。", ts: ts(9) },
  ];
  const { navigate, route } = await import("../router.ts");
  // 旧地址 view=process 进来 = 面板过程页
  navigate({ tab: "work", item: "t3", view: "process", turn: 0 });
  expect(location.search).toBe("?tab=work&item=t3&drawer=process&turn=0");
  expect(route.value.drawer).toBe("process");
  const root = await open("t3", item("t3", "done", { conclusion: "测试没过" }), taskOf("t3"), devOf(msgs, { cwd: "/ws/p" }), { drawer: "process", turn: 0 });
  expect([...root.querySelectorAll(".nx-ptab")].map((x) => x.getAttribute("data-tab"))).toEqual(["process", "changes", "task"]);
  expect([...root.querySelectorAll(".nx-ptab")].map((x) => x.firstChild?.textContent)).toEqual(["过程", "改动", "任务"]);
  expect(root.querySelector(".nx-ptab[data-tab='process'] .nx-err-badge")?.textContent).toBe("⚠ 1");
  expect(root.querySelector(".nx-turn-pos")?.textContent).toContain("第 1 轮 / 1");
  const bad = root.querySelector(".nx-tool[data-err='true']");
  expect(bad).not.toBeNull();
  expect(bad?.querySelector(".nx-tool-body")?.textContent).toContain("error: 1 fail");   // 失败行默认展开错误摘录
  expect(bad?.querySelector(".nx-tool-r")?.textContent).toBe("✗");
  expect(root.querySelector(".nx-tool .nx-tool-k")?.textContent).toBe("Edit");
  expect(root.querySelector(".nx-proc-foot")?.textContent).toContain("任务号 t3 · /ws/p · 审批 策略自动");
  await act(flush);
  expect(root.querySelector(".nx-ptab[data-tab='changes'] .nx-ds")?.textContent).toBe("+4 −0");
  // 改动页
  await click(root.querySelector(".nx-ptab[data-tab='changes']"));
  await act(flush);
  expect(root.querySelector(".nx-repo-line")?.textContent).toContain("1 个文件未提交");
  await click(root.querySelector(".nx-file"));
  expect(root.querySelector(".nx-diff-h")?.textContent).toContain("@@ 1,3 → 1,7");
  expect(root.querySelectorAll(".nx-dl[data-t='+']").length).toBe(4);
  await click(root.querySelectorAll(".nx-dl[data-t='+']")[1]);   // 第二个增行 = 新文件第 5 行
  await click(root.querySelector("[data-act='quote-line']"));
  expect((root.querySelector("textarea.nx-input") as HTMLTextAreaElement).value).toBe("> src/sum.ts:5\n");
  // 本轮：会话里认出的 Edit，对上任务 diff 的文件
  await click(root.querySelector("[data-scope='turn']"));
  expect(root.querySelector(".nx-file-p")?.textContent).toBe("src/sum.ts");
  expect(root.querySelector(".nx-file .nx-ds")?.textContent).toBe("+4 −0");
  // ⌘⇧3 → 任务页：审批档位就地切换，附全局默认链接
  await act(async () => { dispatchEvent(new KeyboardEvent("keydown", { code: "Digit3", key: "3", metaKey: true, shiftKey: true, bubbles: true })); await flush(); });
  expect(location.search).toContain("drawer=task");
  expect(root.querySelector('.nx-approval-mode .nx-mode-seg [data-mode="ask"][data-on="true"]')).toBeTruthy();
  expect(root.querySelector(".nx-approval-mode .nx-mode-settings")?.getAttribute("href")).toBe("/?tab=settings&item=approvals");
  // ✕ → drawer=off，面板关掉
  await click(root.querySelector(".nx-panel-close"));
  expect(location.search).toBe("?tab=work&item=t3&drawer=off");
  expect(root.querySelector(".nx-drawer")).toBeNull();
  render(null, root);
  navigate({ item: null, drawer: null });
});

test("改动页：worktree 已清理时 repo 与 diff 两个接口各抛一句，页面只画一段错误（写清后果与出路），本轮 / 本任务两个范围都是这一段", async () => {
  const gone = { status: 500, body: { ok: false, msg: "工作目录已不存在（可能已清理）" } };
  replies["/api/dev/repo"] = gone;
  replies["/api/dev/repo/diff"] = gone;
  const msgs = [{ role: "user", text: "加 multiply", ts: ts(0) }, { role: "tool", name: "Edit", text: "src/sum.ts", ts: ts(1) }, { role: "assistant", text: "加好了", ts: ts(9) }];
  const root = await open("t4", item("t4", "done", { conclusion: "加好了" }), taskOf("t4"), devOf(msgs, { cwd: "/ws/gone" }), { drawer: "changes" });
  await act(flush); await act(flush);
  const errs = () => [...root.querySelectorAll(".nx-changes .nx-state[data-state='error']")].map((x) => x.textContent);
  expect(errs()).toEqual(["工作目录已不存在（worktree 可能已清理）——拿不到改动；已提交的部分看 PR"]);
  expect(root.querySelector(".nx-changes")?.textContent?.match(/工作目录已不存在/g)?.length).toBe(1);
  expect(root.querySelector("[data-scope='turn']")).not.toBeNull();
  await click(root.querySelector("[data-scope='turn']"));
  expect(errs()).toEqual(["工作目录已不存在（worktree 可能已清理）——拿不到改动；已提交的部分看 PR"]);
  await click(root.querySelector("[data-scope='task']"));
  expect(errs().length).toBe(1);
  delete replies["/api/dev/repo"]; delete replies["/api/dev/repo/diff"];
  render(null, root);
  const { navigate } = await import("../router.ts");
  navigate({ item: null, drawer: null });
});

const REPO = (id: string) => ({ branch: `ownward/${id}`, dirty: 1, ahead: 0, behind: 0, statusShort: " M src/sum.ts", diffStat: " 2 files changed, 5 insertions(+), 1 deletion(-)", recentLog: "", isWorktree: true, gitOk: true, upstream: true, pr: null });
const twoRounds = [
  { role: "user", text: "第一轮：改 a.ts", ts: ts(0) }, { role: "tool", name: "Edit", text: "src/a.ts", ts: ts(1) }, { role: "assistant", text: "a 改好了", ts: ts(5) },
  { role: "user", text: "第二轮：加 multiply", ts: ts(20) }, { role: "tool", name: "Edit", text: "src/sum.ts", ts: ts(21) }, { role: "assistant", text: "加好了", ts: ts(29) },
];
const tf = (path: string, add: number, del: number) => ({ path, add, del, status: "M" });

test("改动 · 本轮：turns 给两轮，第二段按时间窗对上第二轮；文件行 +n −n 来自这一轮，页签尾随跟着变；点开拉 ?turn=<commandId> 的单轮 diff", async () => {
  replies["/api/dev/repo"] = { status: 200, body: REPO("t5") };
  replies["/api/dev/repo/diff"] = { status: 200, body: { ok: true, text: DIFF } };
  replies["/api/dev/repo/turns"] = { status: 200, body: { ok: true, turns: [
    { n: 1, commandId: "c1", startedAt: ts(0), endedAt: ts(6), files: [tf("src/a.ts", 1, 0)], add: 1, del: 0, complete: true },
    { n: 2, commandId: "c2", startedAt: ts(20), endedAt: ts(30), files: [tf("src/sum.ts", 4, 1), tf("src/sum.test.ts", 7, 0)], add: 11, del: 1, complete: true },
  ] } };
  replies["/api/dev/repo/diff?id=t5&turn=c2"] = { status: 200, body: { ok: true, text: DIFF, files: [tf("src/sum.ts", 4, 0)], truncated: false } };
  const root = await open("t5", item("t5", "done", { conclusion: "加好了" }), taskOf("t5"), devOf(twoRounds), { drawer: "changes", turn: 3 });
  await act(flush); await act(flush);
  await click(root.querySelector("[data-scope='turn']"));
  await act(flush);
  expect([...root.querySelectorAll(".nx-file-p")].map((x) => x.textContent)).toEqual(["src/sum.ts", "src/sum.test.ts"]);
  expect([...root.querySelectorAll(".nx-file .nx-ds")].map((x) => x.textContent)).toEqual(["+4 −1", "+7 −0"]);
  expect(root.querySelector(".nx-ptab[data-tab='changes'] .nx-ds")?.textContent).toBe("+11 −1");
  expect(root.querySelector(".nx-turn-note[data-guess]")).toBeNull();
  expect(root.querySelector(".nx-repo-line")?.textContent).toContain("2 个文件");
  calls.length = 0;
  await click(root.querySelector(".nx-file"));
  await act(flush);
  expect(calls.some((c) => c.url === "/api/dev/repo/diff?id=t5&turn=c2")).toBe(true);
  expect(root.querySelector(".nx-diff-h")?.textContent).toContain("@@ 1,3 → 1,7");
  // 回到「本任务」：页签尾随回到仓库读数
  await click(root.querySelector("[data-scope='task']"));
  expect(root.querySelector(".nx-ptab[data-tab='changes'] .nx-ds")?.textContent).toBe("+5 −1");
  render(null, root);
  const { navigate } = await import("../router.ts");
  navigate({ item: null, drawer: null, turn: null });
});

test("改动 · 本轮：turns 回 [] → 退回会话里认出的编辑 × 任务 diff，并有「推测」小字；unavailable 时先写原因；单轮 diff 400 也退回", async () => {
  replies["/api/dev/repo"] = { status: 200, body: REPO("t6") };
  replies["/api/dev/repo/diff"] = { status: 200, body: { ok: true, text: DIFF } };
  replies["/api/dev/repo/turns"] = { status: 200, body: { ok: true, turns: [] } };
  const { navigate } = await import("../router.ts");
  let root = await open("t6", item("t6", "done", { conclusion: "加好了" }), taskOf("t6"), devOf(twoRounds), { drawer: "changes", turn: 3 });
  await act(flush); await act(flush);
  await click(root.querySelector("[data-scope='turn']"));
  await act(flush);
  expect(root.querySelector(".nx-turn-note[data-guess]")?.textContent).toBe("按对话里认出的编辑推测，不是这一轮的精确改动");
  expect(root.querySelector(".nx-file-p")?.textContent).toBe("src/sum.ts");
  expect(root.querySelector(".nx-file .nx-ds")?.textContent).toBe("+4 −0");
  expect(root.querySelector(".nx-changes .nx-state[data-state='error']")).toBeNull();
  render(null, root);
  navigate({ item: null, drawer: null, turn: null });

  // unavailable：这一轮的 files: [] 不读成「没改动」，原因写在推测那一行前面
  replies["/api/dev/repo"] = { status: 200, body: REPO("t7") };
  replies["/api/dev/repo/turns"] = { status: 200, body: { ok: true, turns: [{ n: 1, commandId: "d1", startedAt: ts(20), files: [], add: 0, del: 0, complete: true, unavailable: "CWD_MISSING" }] } };
  root = await open("t7", item("t7", "done", { conclusion: "加好了" }), taskOf("t7"), devOf(twoRounds), { drawer: "changes", turn: 3 });
  await act(flush); await act(flush);
  await click(root.querySelector("[data-scope='turn']"));
  await act(flush);
  expect(root.querySelector(".nx-turn-note[data-guess]")?.textContent).toBe("工作目录已不存在——按对话里认出的编辑推测，不是这一轮的精确改动");
  expect(root.querySelector(".nx-changes")?.textContent).not.toContain("这一轮没有改动");
  expect(root.querySelector(".nx-file-p")?.textContent).toBe("src/sum.ts");
  render(null, root);
  navigate({ item: null, drawer: null, turn: null });

  // 单轮 diff 回 400 TURN_DIFF_UNAVAILABLE：点开那一下之后整页退回推测
  replies["/api/dev/repo"] = { status: 200, body: REPO("t8") };
  replies["/api/dev/repo/turns"] = { status: 200, body: { ok: true, turns: [{ n: 1, commandId: "e1", startedAt: ts(20), files: [tf("src/sum.ts", 4, 0)], add: 4, del: 0, complete: true }] } };
  replies["/api/dev/repo/diff?id=t8&turn=e1"] = { status: 400, body: { ok: false, errorCode: "TURN_DIFF_UNAVAILABLE", msg: "没有可比的快照" } };
  root = await open("t8", item("t8", "done", { conclusion: "加好了" }), taskOf("t8"), devOf(twoRounds), { drawer: "changes", turn: 3 });
  await act(flush); await act(flush);
  await click(root.querySelector("[data-scope='turn']"));
  await act(flush);
  expect(root.querySelector(".nx-turn-note[data-guess]")).toBeNull();
  await click(root.querySelector(".nx-file"));
  await act(flush);
  expect(root.querySelector(".nx-turn-note[data-guess]")?.textContent).toBe("没有可比的快照——按对话里认出的编辑推测，不是这一轮的精确改动");
  expect(root.querySelector(".nx-file-p")?.textContent).toBe("src/sum.ts");
  delete replies["/api/dev/repo"]; delete replies["/api/dev/repo/diff"]; delete replies["/api/dev/repo/turns"];
  render(null, root);
  navigate({ item: null, drawer: null, turn: null });
});


test("头部「…」菜单的「过程与改动」打开当前会话面板：错误计数在菜单关着时可见、不动事项与草稿、焦点进面板并回到「…」", async () => {
  const { navigate, route } = await import("../router.ts");
  const msgs = [
    { role: "user", text: "加 multiply", ts: ts(0) },
    { role: "tool", name: "⚠️ 出错", text: "bun test\nerror: 1 fail", ts: ts(1) },
    { role: "assistant", text: "测试没过，我再看看。", ts: ts(2) },
  ];
  const root = await open("t9", item("t9", "done", { conclusion: "测试没过" }), taskOf("t9"), devOf(msgs, { cwd: "/ws/p" }), { drawer: "off" });
  // 单行顶栏右侧提供「过程与改动」按钮：普通工具报错不在顶栏挂实心红点（规则 12：出错计数留在过程入口与抽屉页签），低频项收在「…」菜单
  const inspectBtn = root.querySelector(".nx-head-tools [data-act='toggle-drawer']") as HTMLButtonElement | null;
  expect(inspectBtn).not.toBeNull();
  expect(root.querySelector(".nx-head-tools .nx-err-dot")).toBeNull();
  expect(root.querySelector(".nx-head-tools .nx-head-st")).toBeNull();
  expect(root.querySelector(".nx-proc-entry .nx-err")?.textContent).toContain("1 出错");
  expect(root.querySelector(".nx-more-menu")).toBeNull();
  // 草稿：开面板不换事项、不发业务请求
  const ta = root.querySelector("textarea.nx-input") as HTMLTextAreaElement;
  ta.value = "这段草稿不能丢"; ta.dispatchEvent(new Event("input", { bubbles: true }));
  calls.length = 0;
  await click(root.querySelector(".nx-head-tools .nx-more-btn"));
  expect(root.querySelector(".nx-more-menu")?.getAttribute("role")).toBe("menu");
  // 菜单可达：保留置顶与角色记忆入口，不再重复放「过程与改动」
  const keys = [...root.querySelectorAll(".nx-more-item")].map((x) => x.getAttribute("data-key"));
  expect(keys).toContain("pin");
  expect(keys).not.toContain("process");
  await click(root.querySelector(".nx-head-tools .nx-more-btn"));
  await click(inspectBtn);
  expect(location.search).toContain("drawer=process");
  expect(route.value.item).toBe("t9");
  expect(calls.filter((c) => /\/api\/dev\/send|\/api\/decisions|\/api\/work/.test(c.url))).toEqual([]);
  expect((root.querySelector("textarea.nx-input") as HTMLTextAreaElement).value).toBe("这段草稿不能丢");
  expect(root.querySelector(".nx-more-menu")).toBeNull();
  expect(root.querySelector(".nx-ptab[data-tab='process'] .nx-err-badge")?.textContent).toBe("⚠ 1");   // 过程页签保留红字计数
  // 焦点进面板；原对话里的「过程 ›」入口还在
  await act(async () => { await new Promise((r) => setTimeout(r, 60)); });
  expect(root.querySelector(".nx-drawer")?.contains(document.activeElement)).toBe(true);
  expect(root.querySelector(".nx-proc-entry")).not.toBeNull();
  // 面板 × 关闭后，焦点回到「过程与改动」入口
  await click(root.querySelector(".nx-panel-close"));
  expect(location.search).toContain("drawer=off");
  await act(async () => { await new Promise((r) => setTimeout(r, 30)); });
  expect(document.activeElement === root.querySelector(".nx-head-tools [data-act='toggle-drawer']")).toBe(true);
  render(null, root);
  navigate({ item: null, drawer: null, turn: null });
});

test("角色工作区：宽屏面板默认收起，手动打开是浮层，关闭回到同一会话", async () => {
  const drawer = await import("../state/drawer.ts");
  const { route } = await import("../router.ts");
  drawer.panelDefaultOpen.value = true;
  drawer.drawerOverlayMode.value = true;
  try {
    const it = item("overlay", "done");
    const root = await open("overlay", it, taskOf("overlay"), devOf([]), { drawer: null }, true);
    expect(drawer.panelOpen.value).toBe(false);
    expect(root.querySelector(".nx-drawer")).toBeNull();
    await openProcessFromMenu(root);
    await act(flush);
    expect(root.querySelector('.nx-item-wrap[data-drawer-overlay="true"]')).not.toBeNull();
    expect(root.querySelector('.nx-drawer[data-overlay="true"]')).not.toBeNull();
    await click(root.querySelector(".nx-rw-drawer-backdrop"));
    expect(route.value.item).toBe("overlay");
    expect(route.value.drawer).toBe("off");
    expect(root.querySelector(".nx-drawer")).toBeNull();
    render(null, root);
  } finally {
    drawer.drawerOverlayMode.value = false;
    drawer.panelDefaultOpen.value = false;
  }
});

test("会话内 AGY ask_question：长方案正文保留在主对话、多题问题卡推荐预选与点选提交发 /api/dev/send、后续回复后自动转只读已答态", async () => {
  replies["/api/dev/repo"] = { status: 200, body: { branch: "ownward/t-agy", dirty: 0, ahead: 0, behind: 0, statusShort: "", diffStat: "", recentLog: "", isWorktree: true, gitOk: true, upstream: true, pr: null } };
  const proposal = "## Onboarding 完整方案\n\n第 1 段：自动探测本机 CLI 工具并引导登录。\n\n第 2 段：扫描历史对话分层沉淀到角色记忆，不刷屏手头事项。\n\n---\n\n拍板下面 2 个边界即可开干：";
  const askCard = {
    id: "call_ask_msu0",
    questions: [
      {
        id: "q1",
        question: "第 1 步对未安装的 CLI 工具，支持到哪一层？",
        options: [
          { label: "自动探测 + 一键设主力 + 一键后台安装", description: "", recommended: true as const },
          { label: "仅做自动探测 + 复制官方安装命令", description: "" },
        ],
      },
      {
        id: "q2",
        question: "需要导入哪些数据源？",
        multiSelect: true as const,
        options: [
          { label: "Claude 历史", description: "", recommended: true as const },
          { label: "AGY 历史", description: "" },
          { label: "Codex 历史", description: "" },
        ],
      },
    ],
  };
  const baseMsgs = [
    { role: "user", text: "评估一下冷启动 Onboarding 方案", ts: ts(0) },
    { role: "assistant", text: "我先看一下现有扫描代码", ts: ts(1) },
    { role: "tool", name: "Read", text: "src/agy-sessions.ts", ts: ts(2) },
    { role: "assistant", text: proposal, ts: ts(10) },
    { role: "tool", name: "AskUserQuestion", text: "1. 第 1 步对未安装的 CLI 工具，支持到哪一层？", askUser: askCard, ts: ts(10) },
  ];
  const it = item("t-agy", "done", { conclusion: "Onboarding 完整方案" });
  const root = await open("t-agy", it, taskOf("t-agy", { final: proposal }), devOf(baseMsgs, { backend: "agy", providerId: "agy", model: "gemini-4-carbon" }), { drawer: "off" });
  await until(() => root.querySelector(".nx-as-q"));

  // 1) 提问前的完整方案正文留在主对话，早先旁白与 Read 进过程（1 条工具记录）
  const assistantBubbles = [...root.querySelectorAll('.nx-chat .nx-msg[data-role="assistant"]')];
  expect(assistantBubbles).toHaveLength(1);
  expect(assistantBubbles[0]!.textContent).toContain("第 2 段：扫描历史对话分层沉淀到角色记忆");
  expect(root.querySelector(".nx-proc-entry")?.textContent).toContain("工具记录 1 条");

  // 2) 问题卡紧贴在正文下方（data-cont=true），推荐项默认预选、带「推荐」徽标、无空说明节点，底部输入框仍可自由打字
  const askWrap = root.querySelector('.nx-chat .nx-msg[data-role="ask"]')!;
  expect(askWrap.getAttribute("data-cont")).toBe("true");
  const qCard = askWrap.querySelector(".nx-as-q")!;
  expect(qCard.getAttribute("data-answered")).toBeNull();
  expect(qCard.querySelector(".nx-as-q-h")?.textContent).toBe("需要你确认");
  expect(qCard.querySelectorAll(".nx-as-q-d").length).toBe(0);
  const ta = root.querySelector("textarea.nx-input") as HTMLTextAreaElement;
  expect(ta.disabled).toBe(false);

  const qItems = [...qCard.querySelectorAll(".nx-as-q-item")];
  expect(qItems).toHaveLength(2);
  const opts = (i: number) => [...qItems[i]!.querySelectorAll<HTMLButtonElement>(".nx-as-q-opt")];
  const pressed = (i: number) => opts(i).filter((b) => b.getAttribute("aria-pressed") === "true").map((b) => b.querySelector("b")?.textContent);
  expect(opts(0).map((b) => !!b.querySelector(".nx-as-q-rec"))).toEqual([true, false]);
  expect(pressed(0)).toEqual(["自动探测 + 一键设主力 + 一键后台安装"]);
  expect(pressed(1)).toEqual(["Claude 历史"]);

  // 3) 切换单选 + 多选并点「提交」，断言发往 /api/dev/send
  await click(opts(0)[1]!);
  await click(opts(1)[1]!);
  expect(pressed(0)).toEqual(["仅做自动探测 + 复制官方安装命令"]);
  expect(pressed(1)).toEqual(["Claude 历史", "AGY 历史"]);

  calls.length = 0;
  await click(qCard.querySelector('[data-act="submit"]'));
  const sent = calls.filter((c) => c.url === "/api/dev/send");
  expect(sent).toHaveLength(1);
  const { lang } = await import("../i18n.ts");
  const sep = lang === "en" ? ", " : "、";
  const expectedText = `我的选择：\n1. 第 1 步对未安装的 CLI 工具，支持到哪一层？ → 仅做自动探测 + 复制官方安装命令\n2. 需要导入哪些数据源？ → Claude 历史${sep}AGY 历史`;
  expect(sent[0]!.body).toMatchObject({ id: "t-agy", text: expectedText });
  expect(typeof sent[0]!.body.clientMutationId).toBe("string");

  // 4) 后续轮次已有用户消息（先验结构化回复还原，再验自由打字回复）→ 只读已答态，无提交按钮
  const { session } = await import("../state/session.ts");
  await act(async () => {
    session.value = {
      id: "t-agy",
      dev: devOf([...baseMsgs, { role: "user", text: expectedText, ts: ts(25) }], { backend: "agy", providerId: "agy", model: "gemini-4-carbon" }) as any,
      error: "",
      loadedAt: Date.now(),
    };
    await flush();
  });
  const answeredStructured = root.querySelector(".nx-chat .nx-as-q")!;
  expect(answeredStructured.getAttribute("data-answered")).toBe("true");
  expect(answeredStructured.querySelector(".nx-as-q-h")?.textContent).toContain("已回答");
  expect(answeredStructured.querySelector('[data-act="submit"]')).toBeNull();
  expect([...answeredStructured.querySelectorAll<HTMLButtonElement>(".nx-as-q-opt")].every((b) => b.disabled)).toBe(true);
  expect([...answeredStructured.querySelectorAll('.nx-as-q-opt[aria-pressed="true"] b')].map((b) => b.textContent)).toEqual([
    "仅做自动探测 + 复制官方安装命令", "Claude 历史", "AGY 历史",
  ]);

  // 自由文本回答：同样只读已答，且不误显「没选，按默认」
  await act(async () => {
    session.value = {
      id: "t-agy",
      dev: devOf([...baseMsgs, { role: "user", text: "第 1 步选 2，数据源全要", ts: ts(30) }], { backend: "agy", providerId: "agy", model: "gemini-4-carbon" }) as any,
      error: "",
      loadedAt: Date.now(),
    };
    await flush();
  });
  const answeredFreeform = root.querySelector(".nx-chat .nx-as-q")!;
  expect(answeredFreeform.getAttribute("data-answered")).toBe("true");
  expect(answeredFreeform.querySelector(".nx-as-q-none")).toBeNull();
  expect(answeredFreeform.querySelector('[data-act="submit"]')).toBeNull();
  render(null, root);
  const { navigate } = await import("../router.ts");
  navigate({ item: null, drawer: null, turn: null });
});

test("AGY 存在未答提问卡时：失败的带图追问不锁死卡片，且输入框在附图发送前拦截并保留草稿与图片", async () => {
  replies["/api/dev/repo"] = { status: 200, body: { branch: "ownward/t-agy-guard", dirty: 0, ahead: 0, behind: 0, statusShort: "", diffStat: "", recentLog: "", isWorktree: true, gitOk: true, upstream: true, pr: null } };
  const askCard = {
    id: "call_guard_1",
    questions: [
      { id: "q1", question: "请确认执行范围：", options: [{ label: "方案 A", description: "", recommended: true as const }, { label: "方案 B", description: "" }] },
    ],
  };
  const msgsWithRejected = [
    { role: "user", text: "旧的直接删了", ts: ts(0) },
    { role: "tool", name: "AskUserQuestion", text: "请确认执行范围：", askUser: askCard, ts: ts(10) },
    { role: "user", text: "📎×1 怎么移动端这个会话内容没有完全显示", ts: ts(20) },
    { role: "system", name: "error", text: "⚠️ 当前有未回答的提问卡，Antigravity 暂不支持带图片回答；请先在上方卡片选择或用纯文字回复，再发送图片", ts: ts(21) },
  ];
  const it = item("t-agy-guard", "done");
  const root = await open("t-agy-guard", it, taskOf("t-agy-guard"), devOf(msgsWithRejected, { backend: "agy", providerId: "agy", model: "gemini-4-carbon" }), { drawer: "off" });
  await until(() => root.querySelector(".nx-as-q"));

  // 1) 失败轮次不把提问卡误判为已回答，仍可点选提交
  const qCard = root.querySelector(".nx-chat .nx-as-q")!;
  expect(qCard.getAttribute("data-answered")).toBeNull();
  expect(qCard.querySelector(".nx-as-q-h")?.textContent).toBe("需要你确认");
  expect(qCard.querySelector('[data-act="submit"]')).not.toBeNull();

  // 2) 输入框占位提示纯文字回答；附图后点发送被前端拦截，不发 /api/dev/send，文字与图片均保留
  const ta = root.querySelector("textarea.nx-input") as HTMLTextAreaElement;
  expect(ta.placeholder).toContain("暂不支持附图");
  const savedReader = g.FileReader;
  g.FileReader = class {
    result = "";
    onload: (() => void) | null = null;
    readAsDataURL() { this.result = "data:image/png;base64,iVBORw0KGgo="; queueMicrotask(() => this.onload?.()); }
  };
  try {
    const fileInput = root.querySelector('.nx-composer input[type="file"]') as HTMLInputElement;
    const imgFile = new File([new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])], "shot.png", { type: "image/png" });
    Object.defineProperty(fileInput, "files", { value: [imgFile], configurable: true });
    await act(async () => {
      fileInput.dispatchEvent(new Event("change", { bubbles: true }));
      await flush();
    });
    expect(root.querySelectorAll(".nx-composer .nx-thumb")).toHaveLength(1);

    ta.value = "带图追问";
    calls.length = 0;
    await click(root.querySelector(".nx-composer .nx-send"));
    expect(calls.filter((c) => c.url === "/api/dev/send")).toHaveLength(0);
    expect(ta.value).toBe("带图追问");
    expect(root.querySelectorAll(".nx-composer .nx-thumb")).toHaveLength(1);

    // 3) 去掉图片后纯文字可正常发送
    await click(root.querySelector(".nx-composer .nx-thumb button"));
    expect(root.querySelectorAll(".nx-composer .nx-thumb")).toHaveLength(0);
    await click(root.querySelector(".nx-composer .nx-send"));
    expect(calls.filter((c) => c.url === "/api/dev/send")).toHaveLength(1);
  } finally {
    g.FileReader = savedReader;
    render(null, root);
    const { navigate } = await import("../router.ts");
    navigate({ item: null, drawer: null, turn: null });
  }
});

test("派任务与追问用户气泡：含附件前缀 + Markdown 多级列表/代码/标题/引用/链接安全渲染且分层，普通短消息保持紧凑自然换行", async () => {
  replies["/api/dev/repo"] = { status: 200, body: { branch: "ownward/t-md", dirty: 0, ahead: 0, behind: 0, statusShort: "", diffStat: "", recentLog: "", isWorktree: true, gitOk: true, upstream: true, pr: null } };
  const imgUrl = `/api/session-image/t-md/${"a".repeat(64)}`;
  const dispatchPrompt = [
    "📎×1 背景：修复 **定时排期** 页样式（定位 `web/src/calendar/`） <script>alert(1)</script>：",
    "",
    "### 改造清单",
    "1. **统一卡片壳**：保持圆角与细描边",
    "   - 左侧：任务名称为主视觉",
    "     - 长标题优雅截断",
    "   - 右侧：固定操作区",
    "2. **验证与验收**：",
    "   - 运行 `./verify.sh`",
    "",
    "> 边界：仅在分支验证，见 [设计规范](https://example.com/design)",
    "",
    "```sh",
    "bun test",
    "```",
  ].join("\n");
  const msgs = [
    { role: "user", text: dispatchPrompt, images: [imgUrl], ts: ts(0) },
    { role: "assistant", text: "收到，开始处理。", ts: ts(5) },
    { role: "user", text: "顺便看下窄屏间距\n谢谢", ts: ts(10) },
    { role: "assistant", text: "窄屏也核验通过。", ts: ts(15) },
  ];
  const it = item("t-md", "done", { headline: "修复定时排期样式", conclusion: "窄屏也核验通过。" });
  const root = await open("t-md", it, taskOf("t-md", { final: "窄屏也核验通过。" }), devOf(msgs), { drawer: "off" });

  const userMsgs = [...root.querySelectorAll(".nx-chat .nx-msg[data-role='user']")];
  expect(userMsgs).toHaveLength(2);

  // 第一条（带图派发指令）：附件标记单独成行，正文走安全 Markdown，无裸符号与 XSS
  const firstMine = userMsgs[0]!.querySelector(".nx-cv-mine")!;
  const att = firstMine.querySelector(".nx-msg-att");
  expect(att).not.toBeNull();
  expect(att?.textContent).toBe("附件 ×1");
  expect(att?.querySelector("svg")).not.toBeNull();

  const md = firstMine.querySelector(".nx-md.nx-user-md")!;
  expect(md).not.toBeNull();
  expect(md.textContent?.startsWith("📎")).toBe(false);
  expect(md.textContent).not.toContain("**");
  expect(md.textContent).not.toContain("###");
  expect(md.textContent).not.toContain("```");
  expect(md.querySelector("script")).toBeNull();
  expect(md.textContent).toContain("<script>alert(1)</script>");
  expect(md.querySelector(".md-h3")?.textContent).toBe("改造清单");
  expect([...md.querySelectorAll("strong")].map((x) => x.textContent)).toEqual(["定时排期", "统一卡片壳", "验证与验收"]);
  expect([...md.querySelectorAll(":not(pre) > code")].map((x) => x.textContent)).toEqual(["web/src/calendar/", "./verify.sh"]);
  expect(md.querySelector("pre.md-code")?.textContent).toBe("bun test");
  expect(md.querySelector("blockquote")?.textContent).toContain("边界：仅在分支验证");
  expect(md.querySelector('a[href="https://example.com/design"]')?.textContent).toBe("设计规范");
  expect(md.querySelectorAll(".md > ol > li")).toHaveLength(2);
  expect(md.querySelectorAll(".md > ol > li:first-child > ul > li")).toHaveLength(2);
  expect(md.querySelectorAll(".md > ol > li:first-child > ul > li:first-child > ul > li")).toHaveLength(1);
  expect(firstMine.querySelector(".nx-imgs img")?.getAttribute("src")).toBe(imgUrl);

  // 第二条（普通短消息）：不画附件行与图片容器，自然换行保留且无多余空行间隔
  const secondMine = userMsgs[1]!.querySelector(".nx-cv-mine")!;
  expect(secondMine.querySelector(".nx-msg-att")).toBeNull();
  expect(secondMine.querySelector(".nx-imgs")).toBeNull();
  const shortParas = [...secondMine.querySelectorAll(".nx-user-md .md > .md-p")].map((x) => x.textContent);
  expect(shortParas).toEqual(["顺便看下窄屏间距", "谢谢"]);
  expect(secondMine.querySelectorAll(".nx-user-md .md-gap")).toHaveLength(0);

  render(null, root);
  const { navigate } = await import("../router.ts");
  navigate({ item: null, drawer: null, turn: null });
});

test("自动压缩系统提示（system name=compact）：渲染为轻量分隔线，不画成用户 /compact 气泡且不拉长业务轮用时", async () => {
  const msgs = [
    { role: "user", text: "盘点置顶与需要我", ts: ts(0) },
    { role: "tool", name: "Read", text: "web/src/work/SidebarMatters.tsx", ts: ts(1) },
    { role: "assistant", text: "盘点完毕，建议采用方案 A。", ts: ts(8) },
    { role: "system", name: "compact", text: "系统已自动压缩上下文", ts: ts(120) },
  ];
  const root = await open("t-compact", item("t-compact", "done", { headline: "盘点置顶与需要我", conclusion: "盘点完毕", acts: ["seen"] }), taskOf("t-compact", { final: "盘点完毕" }), devOf(msgs), { drawer: "off" });
  expect(root.querySelectorAll(".nx-msg[data-role='user']")).toHaveLength(1);
  const div = root.querySelector('.nx-divider[data-kind="compact"]');
  expect(div).not.toBeNull();
  expect(div?.textContent).toBe("系统已自动压缩上下文");
  expect(root.querySelector(".nx-proc-entry")?.textContent).toContain("8 秒");
  expect(root.querySelector(".nx-proc-entry")?.textContent).not.toContain("2 分钟");

  render(null, root);
  const { navigate } = await import("../router.ts");
  navigate({ item: null, drawer: null, turn: null });
});

test("主区对话：用户消息 [附件] 渲染为结构化文件卡片（隐藏绝对路径、支持纯附件与图文混排、不误伤普通 [附件] 文本）", async () => {
  const imgUrl = "/api/session-image/t-att/0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
  const singlePath = "/Users/dev/workspace/ownward/data/uploads/20261207-5puz/安全事件时间线报告.docx";
  const msgs = [
    {
      role: "user",
      text: `看看这个文件\n\n[附件]\n- ${singlePath} (434KB)`,
      ts: ts(0),
    },
    { role: "assistant", text: "收到，已阅读报告。", ts: ts(2) },
    {
      role: "user",
      text: "\n\n[附件]\n- /Users/dev/data/uploads/t-att/Q4 方案 (2).pdf (1.4MB)\n- /Users/dev/data/uploads/t-att/数据明细.xlsx (86KB)",
      ts: ts(4),
    },
    {
      role: "user",
      text: `📎×1 图文一起看\n\n[附件]\n- /Users/dev/data/uploads/t-att/script.ts (12KB)`,
      images: [imgUrl],
      ts: ts(6),
    },
    {
      role: "user",
      text: "邮件模板里要保留：\n\n[附件]\n- 产品方案.docx\n- 报价单.xlsx",
      ts: ts(8),
    },
  ];
  const it = item("t-att", "done", { headline: "检查附件卡片渲染", conclusion: "收到，已阅读报告。" });
  const root = await open("t-att", it, taskOf("t-att", { final: "收到，已阅读报告。" }), devOf(msgs), { drawer: "off" });

  const userMines = [...root.querySelectorAll(".nx-chat .nx-msg[data-role='user'] .nx-cv-mine")];
  expect(userMines).toHaveLength(4);

  // 1) 正文 + 单个中文文件名附件：不裸露绝对路径与 [附件] 标记，卡片显示图标、文件名、格式与大小，title 保留完整路径
  const m1 = userMines[0]!;
  expect(m1.querySelector(".nx-user-md")?.textContent).toBe("看看这个文件");
  expect(m1.textContent).not.toContain("/Users/dev/");
  expect(m1.textContent).not.toContain("[附件]");
  const c1 = m1.querySelectorAll(".nx-file-cards .nx-file-card");
  expect(c1).toHaveLength(1);
  expect(c1[0]!.getAttribute("title")).toBe(singlePath);
  expect(c1[0]!.getAttribute("data-kind")).toBe("doc");
  expect(c1[0]!.querySelector(".nx-file-card-ico svg")).not.toBeNull();
  expect(c1[0]!.querySelector(".nx-file-card-name")?.textContent).toBe("安全事件时间线报告.docx");
  expect(c1[0]!.querySelector(".nx-file-card-sub")?.textContent).toBe("DOCX · 434 KB");

  // 2) 纯附件多文件（无正文）：不渲染正文节点，两张卡片各自带类型归类
  const m2 = userMines[1]!;
  expect(m2.querySelector(".nx-user-md")).toBeNull();
  const c2 = [...m2.querySelectorAll(".nx-file-cards .nx-file-card")];
  expect(c2).toHaveLength(2);
  expect(c2.map((el) => [
    el.getAttribute("data-kind"),
    el.querySelector(".nx-file-card-name")?.textContent,
    el.querySelector(".nx-file-card-sub")?.textContent,
  ])).toEqual([
    ["doc", "Q4 方案 (2).pdf", "PDF · 1.4 MB"],
    ["sheet", "数据明细.xlsx", "XLSX · 86 KB"],
  ]);

  // 3) 图片 + 普通文件混排：图片计数、正文、文件卡、图片缩略图均正常渲染
  const m3 = userMines[2]!;
  expect(m3.querySelector(".nx-msg-att")?.textContent).toBe("附件 ×1");
  expect(m3.querySelector(".nx-user-md")?.textContent).toBe("图文一起看");
  expect(m3.querySelector(".nx-file-card")?.getAttribute("data-kind")).toBe("code");
  expect(m3.querySelector(".nx-file-card-name")?.textContent).toBe("script.ts");
  expect(m3.querySelector(".nx-imgs img")?.getAttribute("src")).toBe(imgUrl);

  // 4) 普通手写 [附件]（相对路径）：不误拆成文件卡片，原文保留在正文
  const m4 = userMines[3]!;
  expect(m4.querySelector(".nx-file-cards")).toBeNull();
  expect(m4.querySelector(".nx-user-md")?.textContent).toContain("[附件]");
  expect(m4.querySelector(".nx-user-md")?.textContent).toContain("产品方案.docx");

  render(null, root);
  const { navigate } = await import("../router.ts");
  navigate({ item: null, drawer: null, turn: null });
});

test("过程错误治理全链路：顶栏安静/真失败状态、无假绿勾、失败组原序折叠非错行、抽屉页签跟随选中轮次", async () => {
  const { navigate } = await import("../router.ts");
  const msgs = [
    // 第 1 轮：无错误
    { role: "user", text: "第一轮", ts: ts(0) },
    { role: "tool", name: "Read", toolName: "Read", callId: "r1", text: "README.md", ts: ts(1) },
    { role: "assistant", text: "第一轮答完", ts: ts(2) },
    // 第 2 轮：4 条前置成功 + 1 条工具报错（带工具名）+ 3 条后置成功 + 1 条旧 Codex (exit 1) + 最终 verify 通过
    { role: "user", text: "第二轮修 bug", ts: ts(10) },
    { role: "tool", name: "Read", toolName: "Read", callId: "c1", text: "a.ts", ts: ts(11) },
    { role: "tool", name: "Read", toolName: "Read", callId: "c2", text: "b.ts", ts: ts(12) },
    { role: "tool", name: "Read", toolName: "Read", callId: "c3", text: "c.ts", ts: ts(13) },
    { role: "tool", name: "Read", toolName: "Read", callId: "c4", text: "d.ts", ts: ts(14) },
    { role: "tool", name: "⚠️ Read", toolName: "Read", callId: "c5", outcome: "error" as const, text: "file does not exist", ts: ts(15) },
    { role: "tool", name: "$", text: "false\n(exit 1)", ts: ts(16) },
    { role: "tool", name: "↳ apply_edits", toolName: "mcp_agy-fast_fast_apply_edits", callId: "c6", outcome: "ok" as const, editedPaths: ["src/a.ts", "src/b.ts"], text: "updated 2 files", ts: ts(17) },
    { role: "tool", name: "验证", callId: "c7", text: "./verify.sh", verify: { label: "verify.sh", scope: "./verify.sh", ok: true, trust: "exit" }, ts: ts(18) },
    { role: "assistant", text: "第二轮修完并验证通过", ts: ts(19) },
  ];
  const root = await open(
    "t-proc",
    item("t-proc", "done", { conclusion: "修完并验证通过" }),
    taskOf("t-proc"),
    devOf(msgs, { turnEnds: [{ type: "completed", at: ts(3), commandId: "cmd-1" }, { type: "completed", at: ts(20), commandId: "cmd-2" }] }),
    { drawer: "process" },
  );
  // 1) 顶栏安静：普通过程错误 + 最终验证通过，绝不挂红点/失败状态
  expect(root.querySelector(".nx-head-tools .nx-err-dot")).toBeNull();
  expect(root.querySelector(".nx-head-tools .nx-head-st")).toBeNull();
  // 2) 过程入口保留红字出错数、真实调用次数（不注水）、真实修改文件数与 verify 绿标
  const entries = [...root.querySelectorAll(".nx-proc-entry")];
  expect(entries.at(-1)?.textContent).toContain("8 次调用");
  expect(entries.at(-1)?.textContent).toContain("改 2 个文件");
  expect(entries.at(-1)?.textContent).toContain("✓ verify.sh");
  expect(entries.at(-1)?.querySelector(".nx-err")?.textContent).toContain("1 出错");
  // 3) 过程抽屉：失败组默认展开，原序折叠前 4 条与后 3 条非错记录，立即露出 Read 报错与原因
  const gaps = [...root.querySelectorAll(".nx-tool-fold-gap")];
  expect(gaps).toHaveLength(2);
  expect(gaps[0]!.textContent).toContain("前 4 条记录 · 展开");
  expect(gaps[1]!.textContent).toContain("后 3 条记录 · 展开");
  const errRow = root.querySelector('.nx-tool[data-err="true"]');
  expect(errRow?.querySelector(".nx-tool-k")?.textContent).toBe("Read");
  expect(errRow?.textContent).toContain("file does not exist");
  // 展开前后折叠段后：普通 Read 调用行绝不画绿色 ✓；旧 Codex (exit 1) 行画红色 ✗ 而非绿勾
  await click(gaps[0]);
  await click(root.querySelector(".nx-tool-fold-gap"));
  const rows = [...root.querySelectorAll(".nx-tool-group-body .nx-tool")];
  const firstRead = rows.find((r) => r.querySelector(".nx-tool-p")?.textContent === "a.ts");
  expect(firstRead?.querySelector('.nx-tool-r[data-tone="ok"]')).toBeNull();
  const legacyExit = rows.find((r) => r.querySelector(".nx-tool-p")?.textContent?.includes("false"));
  expect(legacyExit?.querySelector('.nx-tool-r[data-tone="bad"]')?.textContent).toBe("✗");
  // 4) 抽屉过程页签跟随选中轮次：第 2 轮显示 ⚠ 1，点「‹ 上一轮」切到无错的第 1 轮后红字消失
  expect(root.querySelector(".nx-ptab[data-tab='process'] .nx-err-badge")?.textContent).toBe("⚠ 1");
  await click([...root.querySelectorAll(".nx-turn-nav button")].find((b) => b.textContent?.includes("上一轮")));
  expect(root.querySelector(".nx-ptab[data-tab='process'] .nx-err-badge")).toBeNull();
  render(null, root);

  // 5) 认证失效（零工具错误但 system error / turnEnd=failed）→ 顶栏明确显示「本轮失败」
  const authRoot = await open(
    "t-auth",
    item("t-auth", "done", { failed: true }),
    taskOf("t-auth", { status: "exited", exitCode: 1 }),
    devOf(
      [{ role: "user", text: "查一下", ts: ts(0) }, { role: "system", name: "error", text: "⚠️ 登录过期", ts: ts(1) }],
      { turnEnds: [{ type: "failed", at: ts(1), commandId: "cmd-auth" }] },
    ),
    { drawer: "off" },
  );
  expect(authRoot.querySelector(".nx-head-tools .nx-head-st")?.textContent).toBe("本轮失败");
  render(null, authRoot);
  navigate({ item: null, drawer: null, turn: null });
});

test("已归档会话发追问：回车立刻撤销归档态、派发滚底事件并在 /api/dev/messages 回包前乐观上屏且转进行中", async () => {
  const { archivedAt, resetArchivedIndexForTests } = await import("../role-workspace/store.ts");
  const { watchSession } = await import("../state/session.ts");
  const { resetOptimisticSendForTests } = await import("./session-optimistic.ts");
  const { JUMP_EVENT } = await import("../shortcuts.ts");
  const { navigate } = await import("../router.ts");

  resetArchivedIndexForTests();
  resetOptimisticSendForTests();
  archivedAt.value = { "t-arch-send": Date.now() + 60_000 };
  replies["/api/sessions/archived"] = { status: 200, body: { ok: true, archived: {}, roomsArchived: {} } };
  replies["/api/dev/send"] = { status: 200, body: { ok: true, queued: false, restored: true } };
  replies["/api/dev/messages?id=t-arch-send&tail=1000"] = {
    status: 200,
    body: devOf([{ role: "user", text: "历史问", ts: ts(0) }, { role: "assistant", text: "历史答", ts: ts(1) }], { turn: "idle" }),
  };

  try {
    watchSession("t-arch-send");
    await act(flush);
    const root = await open(
      "t-arch-send",
      item("t-arch-send", "done", { lastAt: Date.now() }),
      taskOf("t-arch-send", { status: "exited", exitCode: 0 }),
      devOf([{ role: "user", text: "历史问", ts: ts(0) }, { role: "assistant", text: "历史答", ts: ts(1) }], { turn: "idle" }),
      { drawer: "off" },
    );
    // 挂起发送后的 /api/dev/messages 回包，验证乐观上屏与 running 态在慢回包之前就立即可见
    let jumpedBottom = false;
    root.querySelector("[data-follow]")?.addEventListener(JUMP_EVENT, (e: Event) => {
      if ((e as CustomEvent).detail === "bottom") jumpedBottom = true;
    });
    const ta = root.querySelector("textarea.nx-input") as HTMLTextAreaElement;
    ta.value = "归档后立刻继续";
    calls.length = 0;
    await click(root.querySelector(".nx-composer .nx-send"));

    expect(jumpedBottom).toBe(true);
    expect(calls.some((c) => c.url === "/api/dev/send")).toBe(true);
    expect(archivedAt.value["t-arch-send"]).toBeUndefined();
    expect(calls.some((c) => c.url === "/api/sessions/archived")).toBe(true);
    expect([...root.querySelectorAll('.nx-msg[data-role="user"]')].at(-1)?.textContent).toContain("归档后立刻继续");
    expect(root.querySelector(".nx-running")).not.toBeNull();
    render(null, root);
  } finally {
    watchSession("");
    resetOptimisticSendForTests();
    resetArchivedIndexForTests();
    delete replies["/api/dev/messages?id=t-arch-send&tail=1000"];
    navigate({ item: null, drawer: null, turn: null });
  }
});

test("任务抽屉确认共享目录再分叉，使用原任务 id，新会话不自动发送", async () => {
  const id = "fork-source";
  replies["/api/dev/fork"] = { status: 200, body: { ok: true, task: { id: "fork-target" } } };
  const root = await open(id, item(id, "done"), taskOf(id), devOf([]), { drawer: "task" });
  const posts = () => calls.filter(c => c.path === "/api/dev/fork");
  await click(await until(() => root.querySelector("[data-act=fork]")));
  expect(root.querySelector(".nx-fork-confirm")?.textContent).toContain("共用工作目录");
  expect(posts()).toHaveLength(0);
  await click(root.querySelector("[data-act=confirm-fork]"));
  expect(posts().map(c => c.body)).toEqual([{ id }]);
  expect(location.search).toContain("fork-target");
  expect(calls.some(c => c.path === "/api/dev/send" && (c.body as any)?.id === "fork-target")).toBeFalse();
  render(null, root);
});

test("Codex 分叉未开启时展示原因，非默认账号不会显示其他账号的额度", async () => {
  const id = "fork-disabled";
  const root = await open(id, item(id, "done"), taskOf(id),
    devOf([], { providerId: "codex", backend: "codex", quotaUnavailable: true, forkUnavailableReason: "disabled" }), { drawer: "task" });
  const button = await until(() => root.querySelector<HTMLButtonElement>("[data-act=fork]"));
  expect(button.disabled).toBeTrue();
  expect(root.textContent).toContain("Codex 会话分叉尚未启用");
  expect(root.querySelector("[data-act=open-fork-settings]")?.textContent).toBe("去开启");
  expect(root.querySelector(".nx-composer-quota")).toBeNull();
  expect(root.querySelector(".nx-quota-detail")).toBeNull();
  render(null, root);
});

test("Codex 线程显示 Fast，确认分叉时勾选父档才提交继承参数", async () => {
  const { caps } = await import("../new/catalog.ts");
  const id = "fork-tier";
  replies["/api/dev/fork"] = { status: 200, body: { ok: true, task: { id: "fork-priority" } } };
  const root = await open(id, item(id, "done"), taskOf(id),
    devOf([], { providerId: "codex", backend: "codex", model: "example", codexServiceTier: "priority" }), { drawer: "task" });
  const old = caps.value;
  try {
    caps.value = { ...old, codexFast: { example: true } };
    await until(() => root.querySelector(".nx-composer .nx-tier-badge"));
    await click(await until(() => root.querySelector("[data-act=fork]")));
    const box = await until(() => root.querySelector<HTMLInputElement>(".nx-fork-confirm .nx-fork-tier input"));
    expect(box.checked).toBe(false);
    await click(box);
    expect(box.checked).toBe(true);
    await click(root.querySelector("[data-act=confirm-fork]"));
    expect(calls.filter(c => c.path === "/api/dev/fork").at(-1)?.body).toEqual({ id, inheritCodexServiceTier: "priority" });
  } finally { render(null, root); caps.value = old; }
});

test("划选引用仅限单条消息正文，保留分享，送出时带选字与原消息身份，不嵌套历史引用", async () => {
  const id = "task-quote";
  const msgs = [
    { role: "user", text: "/new", ts: ts(1), quoteId: "user-1", quote: { messageId: "old", role: "assistant", text: "旧的历史引用" } },
    { role: "assistant", text: "头部**并发风险**尾部", ts: ts(2), quoteId: "assistant-1" },
  ];
  const root = await open(id, item(id, "done"), taskOf(id), devOf(msgs), { drawer: "off" });
  const chat = root.querySelector<HTMLElement>(".nx-chat")!;
  chat.getBoundingClientRect = () => ({ left: 12, top: 24, right: 400, bottom: 500 } as DOMRect);
  const original = Object.getOwnPropertyDescriptor(Range.prototype, "getClientRects");
  Object.defineProperty(Range.prototype, "getClientRects", { configurable: true, value: () => [{ left: 40, top: 35, bottom: 56, right: 200, width: 160, height: 21 }] });
  const select = (start: Node, end: Node) => act(async () => {
    const range = document.createRange();
    range.setStart(start, 0); range.setEnd(end, end.textContent!.length);
    const selection = document.getSelection()!;
    selection.removeAllRanges(); selection.addRange(range);
    document.dispatchEvent(new Event("selectionchange"));
    await sleep(250);
  });
  const post = () => calls.filter(c => c.url === "/api/dev/send");
  const preview = () => root.querySelector(".nx-composer .nx-quote");
  const quoteSelection = () => root.querySelector('[data-act="quote-selection"]');
  try {
    calls.length = 0;
    expect(root.querySelector(".nx-msg .nx-quote")?.textContent).toContain("旧的历史引用");
    await click(root.querySelector('[data-quote-id="user-1"]'));
    expect(preview()?.textContent).toContain("/new");
    expect(preview()?.textContent).not.toContain("旧的历史引用");
    const user = chat.querySelector(".nx-msg[data-role=user] .md-p")!.firstChild!;
    const risk = chat.querySelector(".nx-msg[data-role=assistant] strong")!.firstChild!;
    await select(user, risk);
    expect(quoteSelection()).toBeNull();
    expect(root.querySelector('[data-act="share-selection"]')).not.toBeNull();
    await select(risk, risk);
    const bar = root.querySelector(".nx-selection")!;
    expect([...bar.querySelectorAll("button")].map(b => b.getAttribute("aria-label"))).toEqual(["引用回复", "分享所选"]);
    expect(bar.querySelectorAll('svg[aria-hidden="true"]')).toHaveLength(2);
    expect(bar.textContent).toBe("");
    await click(quoteSelection());
    expect(preview()?.textContent).toContain("并发风险");
    expect(preview()?.textContent).not.toContain("头部");
    expect(post()).toHaveLength(0);
    const input = root.querySelector<HTMLTextAreaElement>(".nx-input")!;
    input.value = "举个例子";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await click(root.querySelector(".nx-send"));
    expect(post()).toHaveLength(1);
    expect(post()[0].body).toMatchObject({ id, text: "举个例子", quote: { messageId: "assistant-1", role: "assistant", text: "并发风险" } });
    expect(preview()).toBeNull();
  } finally {
    if (original) Object.defineProperty(Range.prototype, "getClientRects", original);
    else Reflect.deleteProperty(Range.prototype, "getClientRects");
    document.getSelection()?.removeAllRanges();
    render(null, root); root.remove();
  }
});

test("旁观、等审批或缺消息身份时没有引用操作", async () => {
  const id = "task-no-quote";
  for (const extra of [{ control: "observing" }, { operability: "read-only" }, { pending: [{ id: "p" }] }, {}]) {
    const msg = { role: "user", text: "原话", ts: ts(1), quoteId: Object.keys(extra).length ? "m1" : undefined };
    const root = await open(id, item(id, "done"), taskOf(id), devOf([msg], extra), { drawer: "off" });
    try {
      expect(root.querySelector('[data-act="quote-message"]')).toBeNull();
    } finally { render(null, root); root.remove(); }
  }
});
