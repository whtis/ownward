// 主助手对话冒烟（happy-dom）：消息用 work/ChatView 同一套「22px 方头像 + 正文包裹层」（DESIGN §6），
// 派发卡 / 选角色卡收在包裹层里、在正文下面——不是 .nx-msg 的直接子元素。
// 2026-11-05 生产实撞：W6 C 块把 .nx-msg 改成横向 flex（头像 + 包裹层）后，这里还是 who / 正文 / 派发卡三个平铺，
// 派发卡把正文挤成一列单字。和 work/dom-smoke.test.ts 一样往 globalThis 装整套 DOM，verify.sh 单独一个进程跑。
import { afterAll, beforeAll, expect, test } from "bun:test";
import { Window } from "happy-dom";
import type { AssistantState } from "../types.ts";

const win = new Window({ url: "http://127.0.0.1:4517/?tab=work&item=assistant" });
const g = globalThis as any;
const KEYS = ["window", "document", "navigator", "location", "history", "localStorage", "sessionStorage", "HTMLElement", "HTMLTextAreaElement", "HTMLInputElement", "HTMLSelectElement", "HTMLDialogElement",
  "Element", "Node", "Text", "Event", "KeyboardEvent", "MouseEvent", "CustomEvent", "matchMedia", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame", "addEventListener", "removeEventListener", "dispatchEvent", "DocumentFragment", "SVGElement"];
const saved: Record<string, unknown> = {};
let h: any, render: any, act: any;
const ST: AssistantState = { messages: [
  { id: "u1", role: "user", text: "把上面链接文档的内容写入到下面文档中", ts: "2026-11-04T08:15:00Z" },
  { id: "a1", role: "assistant", text: "交给业务运营按规则把内容写入目标飞书文档", ts: "2026-11-04T08:15:10Z", replyTo: "u1", dispatch: { taskId: "20261104-ops1", roleName: "业务运营", mode: "new" } },
  { id: "r1", role: "assistant", text: "已完成。目标文档从 revision 12 更新到 31。", ts: "2026-11-04T08:29:00Z", replyTo: "u1", reportFor: "a1", report: { taskId: "20261104-ops1", roleName: "业务运营", outcome: "done" } },
  { id: "u2", role: "user", text: "日报编号不对", ts: "2026-11-04T09:00:00Z" },
  { id: "a2", role: "assistant", text: "拿不准交给谁", ts: "2026-11-04T09:00:05Z", replyTo: "u2", ask: { instruction: "改日报编号，交给谁？", options: [{ roleId: "erp", name: "ERP Owner" }] } },
] };
let CUR: AssistantState = ST;
let DECISIONS: unknown[] = [];
const CATALOG = {
  claude: { label: "Claude Code", source: "cli-help", models: ["opus", "sonnet", "haiku"], efforts: ["low", "medium", "high", "xhigh", "max"] },
  codex: { label: "Codex", source: "cli-models", defaultModel: "gpt-5.6-sol", models: [{ slug: "gpt-5.6-sol", displayName: "GPT-5.6-Sol", efforts: ["low", "medium", "high", "xhigh", "max", "ultra"], defaultEffort: "low" }] },
  codebuddy: { label: "CodeBuddy", source: "cli-help", models: ["hy4std"], efforts: ["minimal", "low", "medium", "high", "xhigh", "max"] },
  agy: { label: "Antigravity", source: "cli-models", defaultModel: "gemini-4-carbon", models: ["gemini-4-carbon"], efforts: ["low", "medium", "high"], modelEfforts: { "gemini-4-carbon": ["low", "medium", "high"] }, modelInfo: { "gemini-4-carbon": { displayName: "Gemini 4 Carbon", defaultEffort: "medium" } } },
  pi: { label: "pi", source: "disabled", models: [], efforts: ["off", "minimal", "low", "medium", "high", "xhigh", "max"] },
  enabled: { claude: true, codex: true, codebuddy: true, agy: true, pi: false },
};
const reply = (url: string): unknown => {
  if (url === "/api/assistant") return CUR;
  if (url === "/api/decisions") return DECISIONS;
  if (url === "/api/providers/catalog") return CATALOG;
  if (url.startsWith("/api/work/items")) return { items: [], columns: { "needs-you": 0, running: 0, done: 0 }, generatedAt: "" };
  return { ok: true };
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const posts: { url: string; body: any }[] = [];
let onPost: ((url: string, body: any) => Response | void) | undefined;

beforeAll(async () => {
  for (const k of KEYS) { saved[k] = g[k]; const v = (win as any)[k]; g[k] = typeof v === "function" && /^[a-z]/.test(k) ? v.bind(win) : v; }
  saved.fetch = g.fetch;
  g.fetch = async (url: string, init?: RequestInit) => {
    if (init?.method === "POST") {
      const body = JSON.parse(String(init.body || "{}"));
      posts.push({ url: String(url), body });
      const result = onPost?.(String(url), body);
      if (result) return result;
    }
    return new Response(JSON.stringify(reply(String(url).split("?")[0])), { status: 200 });
  };
  ({ h, render } = await import("preact"));
  ({ act } = await import("preact/test-utils"));
  (await import("../router.ts")).resetRouteForTests();
});
afterAll(() => { for (const k of Object.keys(saved)) g[k] = saved[k]; win.close(); });

test("方案 B 掌柜案头与 Bento 卡片：无底部常驻输入框、按钮首格开卡；等你拍板默认展开、已收口折进「已收口委托」，展开后方头像 + 包裹层 + 结论卡结构完整", async () => {
  const { AssistantView } = await import("./AssistantView.tsx");
  const root = document.createElement("div"); document.body.appendChild(root);
  await act(() => render(h(AssistantView, { itemId: "assistant" }), root));
  // 轮询拿到状态后 signal 触发的重渲染要再过一个 tick：等块出现，最多 2s
  for (let i = 0; i < 100 && !root.querySelector(".nx-as-block"); i++) await act(async () => { await sleep(20); });
  // 方案 B：页顶掌柜头牌 + 无底部常驻输入区；点「新开事卡」才在首格展开开卡框
  expect(root.querySelector(".nx-as-hero .nx-as-shiba-av img")?.getAttribute("src")).toBe("/achai.png");
  expect(root.querySelector(".nx-bento-composer")).toBeNull();
  expect(root.querySelector(".nx-composer")).toBeNull();
  await act(() => { (root.querySelector('[data-act="new-card"]') as HTMLButtonElement).click(); });
  expect(root.querySelector(".nx-bento-composer textarea")).not.toBeNull();
  await act(() => { (root.querySelector('[data-act="close-new-card"]') as HTMLButtonElement).click(); });
  expect(root.querySelector(".nx-bento-composer")).toBeNull();

  // 等你拍板（u2）在活跃区默认展开；未手动收口的 u1 也在案头（紧凑瓷砖），可点「完成」收进「已收口委托」
  expect(root.querySelectorAll(".nx-as-block").length).toBe(2);
  expect(root.querySelector('[data-key="u2"]')?.getAttribute("data-expanded")).toBe("true");
  expect(root.querySelector('[data-key="u1"]')?.getAttribute("data-expanded")).toBe("false");
  expect(root.querySelector('[data-key="u1"] [data-act="card-seen"]')).toBeNull();
  expect(root.querySelector('[data-key="u1"] [data-act="card-archive"]')).not.toBeNull();
  // 点「完成」：发 /api/assistant/archive，卡片移进折叠的「已收口委托（1）」；展开后再点瓷砖看详情
  posts.length = 0;
  CUR = { ...ST, archivedThreads: { u1: "2026-11-04T09:05:00Z" } };
  await act(async () => { (root.querySelector('[data-key="u1"] [data-act="card-archive"]') as HTMLButtonElement).click(); await sleep(30); });
  expect(posts.some((p) => p.url === "/api/assistant/archive" && p.body.threadId === "u1" && p.body.archived === true)).toBe(true);
  expect(root.querySelectorAll(".nx-as-block").length).toBe(1);
  const settledToggle = root.querySelector<HTMLButtonElement>('[data-act="toggle-settled"]')!;
  expect(settledToggle.textContent).toContain("1");
  await act(() => { settledToggle.click(); });
  expect(root.querySelectorAll(".nx-as-block").length).toBe(2);
  expect(root.querySelector('[data-key="u1"] [data-act="card-unarchive"]')).not.toBeNull();
  expect(root.querySelector('[data-key="u1"]')?.getAttribute("data-expanded")).toBe("false");
  await act(() => { (root.querySelector('[data-key="u1"] [data-act="expand-card"]') as HTMLButtonElement).click(); });
  expect(root.querySelector('[data-key="u1"]')?.getAttribute("data-expanded")).toBe("true");
  CUR = ST;

  const mine = root.querySelector('[data-key="u1"] .nx-msg[data-role="user"]')!;
  expect([...mine.children].map((x) => x.className)).toEqual(["nx-cv-av me", "nx-cv-body nx-cv-mine"]);
  expect(mine.querySelector(".nx-cv-body > .nx-cv-who > b")?.textContent).toBe("我");
  expect(mine.querySelector(".nx-cv-body > .nx-md.nx-user-md")?.textContent).toBe("把上面链接文档的内容写入到下面文档中");

  const bot = root.querySelectorAll('.nx-msg[data-role="assistant"]');
  expect(bot.length).toBe(2);
  for (const b of bot) expect([...b.children].map((x) => x.className)).toEqual(["nx-cv-av assistant", "nx-cv-body"]);
  const botU1 = root.querySelector('[data-key="u1"] .nx-msg[data-role="assistant"]')!;
  const botU2 = root.querySelector('[data-key="u2"] .nx-msg[data-role="assistant"]')!;
  expect(botU1.querySelector(".nx-cv-av img")?.getAttribute("src")).toBe("/achai.png");
  expect(botU1.querySelector(".nx-cv-body > .nx-cv-who > b")?.textContent).toBe("Ownward");
  // 派发卡紧跟在正文（markdown 渲染的 .nx-md）后面、同在包裹层里（不是 .nx-msg 的直接子元素）
  expect(botU1.querySelector(".nx-cv-body > .nx-md.nx-doc")?.textContent).toBe("交给业务运营按规则把内容写入目标飞书文档");
  const card = botU1.querySelector(".nx-cv-body > .nx-md + .nx-as-card")!;
  expect(card).not.toBeNull();
  expect(card.querySelector(".nx-as-card-l1 b")?.textContent).toBe("业务运营");
  expect(botU1.querySelector(".nx-msg > .nx-as-card")).toBeNull();
  // 选角色卡同理
  expect(botU2.querySelector(".nx-cv-body > .nx-md + .nx-as-ask")).not.toBeNull();
  expect(botU2.querySelector(".nx-msg > .nx-as-ask")).toBeNull();
  // 角色结论卡是块的直接子元素，不在消息里
  const rep = root.querySelector(".nx-as-block > .nx-role-report")!;
  expect(rep).not.toBeNull();
  expect(rep.querySelector(".nx-rr-head b")?.textContent).toBe("业务运营 的结论");
  // 老 daemon（没有 activity / mode）：了解情况卡、正在问提示、简化模式芯片都不画，页面照常
  expect(root.querySelector(".nx-as-cons")).toBeNull();
  expect(root.querySelector(".nx-as-asking")).toBeNull();
  expect(root.querySelector(".nx-as-mode, .nx-as-simple")).toBeNull();
  render(null, root);
});

test("了解情况：在问的展开带实时计时（只改计时那几个字）；都结束的折成「问了 …」可点开；输入框上方「正在问」；简化模式芯片", async () => {
  const now = Date.now(), ago = (s: number) => new Date(now - s * 1000).toISOString();
  CUR = { mode: "simple", busy: ["q1"], messages: [
    { id: "q0", role: "user", text: "客户 A 的合同到哪了", ts: ago(600) },
    { id: "b0", role: "assistant", text: "合同在法务审，回款下周。", ts: ago(560), replyTo: "q0", mode: "simple" },
    { id: "q1", role: "user", text: "登录页谁在改", ts: ago(90) },
  ], activity: [   // 新的在前（服务端口径）
    { id: "c9", kind: "consult", roleId: "ops", roleName: "业务运营", question: "日报编号规则", state: "failed", startedAt: ago(70), endedAt: ago(65), replyTo: "", answer: "角色主会话没建出来" },
    { id: "c4", kind: "consult", roleId: "web", roleName: "web-portal", question: "登录页谁在改，改到哪了", state: "answered", startedAt: ago(75), endedAt: ago(60), replyTo: "q1", answer: "**我在改**，今天合" },
    { id: "c3", kind: "consult", roleId: "erp", roleName: "ERP", question: "登录页和 ERP 有关吗", state: "running", startedAt: ago(80), replyTo: "q1" },
    { id: "c2", kind: "consult", roleId: "web", roleName: "web-portal", question: "合同页有改动吗", state: "failed", startedAt: ago(590), endedAt: ago(585), replyTo: "q0", answer: "角色主会话没起来" },
    { id: "c1", kind: "consult", roleId: "erp", roleName: "ERP", question: "客户 A 的合同状态？顺便看回款", state: "answered", startedAt: ago(595), endedAt: ago(570), replyTo: "q0", answer: "法务审核中" },
    { id: "c0", kind: "consult", roleId: "fin", roleName: "财务", question: "回款到哪了", state: "timeout", startedAt: ago(598), endedAt: ago(580), replyTo: "q0", answer: "**下周**到账", late: true, outcome: "done" },
  ] };
  const { AssistantView } = await import("./AssistantView.tsx");
  const root = document.createElement("div"); document.body.appendChild(root);
  await act(() => render(h(AssistantView, { itemId: "assistant" }), root));
  for (let i = 0; i < 100 && !root.querySelector(".nx-as-cons"); i++) await act(async () => { await sleep(20); });

  // 页头芯片 + 展开 q0 看单条回话元数据行（未手动收口的已回复卡直接留在案头）
  const chip = root.querySelector(".nx-item-head .nx-as-mode")!;
  expect(chip.textContent).toBe("简化模式");
  expect(chip.getAttribute("title")).toBe("长期会话不可用，正在用一次性分派");
  await act(() => { (root.querySelector('[data-key="q0"] [data-act="expand-card"]') as HTMLButtonElement).click(); });
  expect(root.querySelector('[data-key="q0"] .nx-msg[data-role="assistant"] .nx-cv-who .nx-as-simple')?.textContent).toBe("简化模式");

  // 在问的那一块：卡在我那句下面、回话上面；展开；行按 startedAt 正序；计时 mono
  const live = root.querySelector('[data-key="q1"]')!;
  const card = live.querySelector('.nx-msg[data-role="user"] + .nx-as-cons')!;
  expect(card).not.toBeNull();
  const head = card.querySelector(".nx-as-cons-h")!;
  expect(head.getAttribute("aria-expanded")).toBe("true");
  expect(head.textContent).toContain("正在了解情况");
  const rows = [...card.querySelectorAll(".nx-as-cons-row")];
  expect(rows.map((r) => r.querySelector(".nx-as-cons-name")?.textContent)).toEqual(["ERP", "web-portal"]);
  expect(rows[0].querySelector(".nx-as-cons-q")?.textContent).toBe("登录页和 ERP 有关吗");
  expect(rows[1].querySelector(".nx-as-cons-q")?.textContent).toBe("登录页谁在改");
  expect(rows[1].querySelector(".nx-as-cons-st")?.textContent).toBe("已答");
  const st0 = rows[0].querySelector(".nx-as-cons-st")!;
  expect(st0.textContent).toMatch(/^正在问 · 1 分 2\d 秒$/);
  expect(rows[0].querySelector(".nx-as-cons-sw")?.getAttribute("style")).toMatch(/--c: ?#[0-9A-F]{6}/i);
  // 每秒只改计时那几个字：一秒后文字变了，行按钮还是原来那个元素
  // 组件渲染次数用 preact 的 options.__r（_render 钩子，每渲染一个组件调一次）数：这一秒里应当是 0
  const { options } = await import("preact");
  const o = options as any, prevRender = o.__r;
  let renders = 0;
  o.__r = (v: unknown) => { renders++; prevRender?.(v); };
  const btn = rows[0].querySelector(".nx-as-cons-rb"), before = st0.textContent;
  await act(async () => { await sleep(1100); });
  o.__r = prevRender;
  expect(rows[0].querySelector(".nx-as-cons-rb")).toBe(btn);
  expect(st0.textContent).not.toBe(before);
  expect(renders).toBe(0);

  // 输入框上方一行（不发请求，从 activity 算）
  expect(root.querySelector(".nx-as-asking")?.textContent).toBe("正在问 ERP…");

  // 都结束的那一块：折成一行，失败数照写；点开看行，点行看问题与答复（答复走 markdown）
  const done = root.querySelector('[data-key="q0"] .nx-as-cons')!;
  const dh = done.querySelector(".nx-as-cons-h")!;
  expect(dh.getAttribute("aria-expanded")).toBe("false");
  // 分隔符跟界面语言走（en 用「, 」）：verify 的环境里 happy-dom 的 navigator 语言可能是英文、而测试里没有词典，所以按 lang 断言
  const { lang } = await import("../i18n.ts");
  const sep = lang === "en" ? ", " : "、";
  expect(dh.querySelector(".nx-as-cons-t")?.textContent).toBe(`问了 财务${sep}ERP${sep}web-portal`);
  expect(dh.querySelectorAll(".nx-as-cons-n").length).toBe(1);   // 迟到已答不再算「超时」
  expect(dh.querySelector('.nx-as-cons-n[data-tone="bad"]')?.textContent).toBe("1 条失败");
  expect(done.querySelector(".nx-as-cons-list")).toBeNull();
  o.__r = (v: unknown) => { renders++; prevRender?.(v); };   // 反证钩子是活的：点开卡片那一下会有组件渲染
  await act(() => { (dh as HTMLElement).click(); });
  o.__r = prevRender;
  expect(renders).toBeGreaterThan(0);
  expect(dh.getAttribute("aria-expanded")).toBe("true");
  const drows = [...done.querySelectorAll(".nx-as-cons-row")];
  // 超时后迟到的答复：状态字按 outcome 写「超时后已答」（tertiary），答复走 markdown
  expect(drows.map((r) => r.querySelector(".nx-as-cons-st")?.textContent)).toEqual(["超时后已答", "已答", "失败"]);
  expect(drows[0].querySelector(".nx-as-cons-st")?.getAttribute("data-tone")).toBe("done");
  await act(() => { (drows[0].querySelector(".nx-as-cons-rb") as HTMLElement).click(); });
  expect(drows[0].querySelector(".nx-as-cons-d .nx-md strong")?.textContent).toBe("下周");
  expect(drows[0].querySelector(".nx-as-cons-why")).toBeNull();
  drows.shift();
  expect(drows[1].querySelector('.nx-as-cons-st[data-tone="bad"]')).not.toBeNull();
  const rb = drows[0].querySelector(".nx-as-cons-rb") as HTMLElement;
  expect(rb.getAttribute("aria-expanded")).toBe("false");
  await act(() => { rb.click(); });
  expect(rb.getAttribute("aria-expanded")).toBe("true");
  expect(drows[0].querySelector(".nx-as-cons-full")?.textContent).toBe("问：客户 A 的合同状态？顺便看回款");
  expect(drows[0].querySelector(".nx-as-cons-d .nx-md")?.textContent).toContain("法务审核中");
  await act(() => { (drows[1].querySelector(".nx-as-cons-rb") as HTMLElement).click(); });
  expect(drows[1].querySelector(".nx-as-cons-why")?.textContent).toBe("角色主会话没起来");

  // replyTo 为空的（c9）：不挂在正在安排的 q1 下面，进独立的「其他了解情况」块——卡片墙内独立占行；没在跑就折成一行，失败照写
  const other = root.querySelector('.nx-as-cons[data-kind="other"]')!;
  expect(other).not.toBeNull();
  expect(other.closest(".nx-as-block")).toBeNull();
  expect(root.querySelector(".nx-bento-grid")?.contains(other)).toBe(true);
  expect(other.querySelector(".nx-as-cons-k")?.textContent).toBe("其他了解情况");
  expect(other.querySelector(".nx-as-cons-t")?.textContent).toBe("问了 业务运营");
  expect(other.querySelector('.nx-as-cons-n[data-tone="bad"]')?.textContent).toBe("1 条失败");
  expect(other.querySelector(".nx-as-cons-h")?.getAttribute("aria-expanded")).toBe("false");
  expect([...root.querySelectorAll(".nx-as-cons-name")].filter((x) => x.textContent === "业务运营" && !other.contains(x))).toEqual([]);
  render(null, root);
  CUR = ST;
});

test("主助手回话正文按 markdown 画（和结论卡同一个 Md）；error 回话仍是纯文本", async () => {
  CUR = { messages: [
    { id: "u9", role: "user", text: "流程怎么走", ts: "2026-11-04T10:00:00Z" },
    { id: "b9", role: "assistant", text: "**流程**分三步：\n\n- 先问 `ERP`\n- 再派发", ts: "2026-11-04T10:00:05Z", replyTo: "u9" },
    { id: "e9", role: "assistant", text: "出错了：**x** 原样", ts: "2026-11-04T10:00:06Z", replyTo: "u9", error: true },
  ] };
  const { AssistantView } = await import("./AssistantView.tsx");
  const root = document.createElement("div"); document.body.appendChild(root);
  await act(() => render(h(AssistantView, { itemId: "assistant" }), root));
  for (let i = 0; i < 100 && !root.querySelector('[data-key="u9"]'); i++) await act(async () => { await sleep(20); });
  const body = root.querySelector('[data-key="u9"] .nx-msg[data-role="assistant"] .nx-cv-body')!;
  expect(body.querySelector(".nx-msg-text")).toBeNull();
  expect(body.querySelector(".nx-md strong")?.textContent).toBe("流程");
  expect(body.querySelectorAll(".nx-md li").length).toBe(2);
  expect(body.querySelector(".nx-md code")?.textContent).toBe("ERP");
  expect(body.textContent).not.toContain("**");
  const err = root.querySelector('[data-key="u9"] .nx-alert[data-kind="error"]')!;
  expect(err.textContent).toBe("出错了：**x** 原样");
  expect(err.querySelector("strong")).toBeNull();
  render(null, root);
  CUR = ST;
});

test("ask_user 卡：按需载入；每题标题 + 选项（推荐项预选、带「推荐」、说明一行），多选可多选；提交一次交全部（带卡 id），提交过只读显示选了什么", async () => {
  const opt = (label: string, rec = false) => ({ label, description: `选 ${label} 的意思`, ...(rec ? { recommended: true as const } : {}) });
  const card = { id: "ask-1", modelInput: true as const, questions: [
    { id: "q1", header: "范围", question: "改动范围多大？", options: [opt("只改网页", true), opt("三端一起")] },
    { id: "ship", question: "怎么上线？", multiSelect: true as const, options: [opt("预发布", true), opt("直接上生产"), opt("先不上")] },
  ] };
  const base: AssistantState = { messages: [
    { id: "u5", role: "user", text: "把登录页改一下", ts: "2026-11-04T11:00:00Z" },
    { id: "a5", role: "assistant", text: "开工前有几件事需要你定（可以直接回复）：…", ts: "2026-11-04T11:00:09Z", replyTo: "u5", askUser: card },
  ] };
  CUR = base;
  posts.length = 0;
  const { AssistantView } = await import("./AssistantView.tsx");
  const root = document.createElement("div"); document.body.appendChild(root);
  await act(() => render(h(AssistantView, { itemId: "assistant" }), root));
  for (let i = 0; i < 100 && !root.querySelector(".nx-as-q"); i++) await act(async () => { await sleep(20); });
  const blk = root.querySelector('[data-key="u5"]')!;
  expect(blk.getAttribute("data-state")).toBe("ask");
  expect(blk.querySelector(".nx-as-st")?.textContent).toBe("等你回答");
  // 卡在 Ownward 那条的包裹层里，替掉纯文本兜底
  const q = blk.querySelector('.nx-msg[data-role="assistant"] .nx-cv-body > .nx-as-q')!;
  expect(q).not.toBeNull();
  expect(blk.querySelector('.nx-msg[data-role="assistant"] .nx-md')).toBeNull();
  expect(q.getAttribute("data-answered")).toBeNull();
  const items = [...q.querySelectorAll(".nx-as-q-item")];
  expect(items.map((x) => x.querySelector(".nx-as-q-t")?.textContent)).toEqual(["范围改动范围多大？", "怎么上线？可多选"]);
  const opts = (i: number) => [...items[i].querySelectorAll<HTMLButtonElement>(".nx-as-q-opt")];
  const pressed = (i: number) => opts(i).filter((b) => b.getAttribute("aria-pressed") === "true").map((b) => b.querySelector("b")?.textContent);
  expect(opts(0).map((b) => b.querySelector(".nx-as-q-d")?.textContent)).toEqual(["选 只改网页 的意思", "选 三端一起 的意思"]);
  expect(opts(0).map((b) => !!b.querySelector(".nx-as-q-rec"))).toEqual([true, false]);
  expect(pressed(0)).toEqual(["只改网页"]);
  expect(pressed(1)).toEqual(["预发布"]);
  // 单选换一个；多选叠一个
  await act(() => { opts(0)[1].click(); });
  await act(() => { opts(1)[2].click(); });
  expect(pressed(0)).toEqual(["三端一起"]);
  expect(pressed(1)).toEqual(["预发布", "先不上"]);
  const submit = q.querySelector<HTMLButtonElement>('[data-act="submit"]')!;
  expect(submit.disabled).toBe(false);
  await act(async () => { submit.click(); await sleep(30); });
  const sent = posts.filter((p) => p.url.startsWith("/api/assistant/send"));
  expect(sent).toHaveLength(1);
  const { lang } = await import("../i18n.ts");
  const sep = lang === "en" ? ", " : "、";
  expect(sent[0].body).toMatchObject({ text: `我的选择：\n1. 改动范围多大？ → 三端一起\n2. 怎么上线？ → 预发布${sep}先不上`, answers: { askId: "ask-1", picks: [{ id: "q1", labels: ["三端一起"] }, { id: "ship", labels: ["预发布", "先不上"] }] } });
  expect(typeof sent[0].body.clientMutationId).toBe("string");
  // 提交成功：键都锁住，等轮询拿到 answer
  expect(submit.disabled).toBe(true);
  expect(opts(0).every((b) => b.disabled)).toBe(true);
  // 服务端投影了 answer：只读，显示当时选的；没有「提交」
  CUR = { messages: [...base.messages.map((m) => m.askUser ? { ...m, askUser: { ...card, answer: { msgId: "u6", ts: "2026-11-04T11:01:00Z", picks: [{ id: "q1", labels: ["三端一起"] }] } } } : m),
    { id: "u6", role: "user", text: "我的选择：…", ts: "2026-11-04T11:01:00Z", answers: { askId: "ask-1", picks: [{ id: "q1", labels: ["三端一起"] }] } }] };
  const { pollAssistant } = await import("./store.ts");
  await act(async () => { await pollAssistant(); await sleep(20); });
  const done = root.querySelector('[data-key="u5"] .nx-as-q')!;
  expect(done.getAttribute("data-answered")).toBe("true");
  expect(done.querySelector(".nx-as-q-h")?.textContent).toContain("已回答");
  expect(done.querySelector('[data-act="submit"]')).toBeNull();
  const ditems = [...done.querySelectorAll(".nx-as-q-item")];
  expect([...ditems[0].querySelectorAll('.nx-as-q-opt[aria-pressed="true"] b')].map((b) => b.textContent)).toEqual(["三端一起"]);
  expect(ditems[1].querySelectorAll('.nx-as-q-opt[aria-pressed="true"]').length).toBe(0);
  expect(ditems[1].querySelector(".nx-as-q-none")?.textContent).toBe("没选，按默认");
  expect([...done.querySelectorAll<HTMLButtonElement>(".nx-as-q-opt")].every((b) => b.disabled)).toBe(true);
  expect(root.querySelector('[data-key="u5"]')?.getAttribute("data-state")).not.toBe("ask");
  render(null, root);
  CUR = ST;
});

test("卡片墙不受历史 /new 分隔线清空：头牌仅保留「新开事卡」唯一入口，末尾有 divider 时仍完整呈现全部卡片与状态台，回首页事件收起临时编辑态", async () => {
  CUR = { busy: ["n1"], archivedThreads: { o1: "2026-11-08T10:00:00Z", o2: "2026-11-08T10:00:00Z" }, messages: [
    { id: "o1", role: "user", text: "旧问题甲", ts: "2026-11-08T08:00:00Z" },
    { id: "oa", role: "assistant", text: "旧回答甲", ts: "2026-11-08T08:00:05Z", replyTo: "o1" },
    { id: "o2", role: "user", text: "旧问题乙（派出去了）", ts: "2026-11-08T08:01:00Z" },
    { id: "ob", role: "assistant", text: "交给 ERP", ts: "2026-11-08T08:01:05Z", replyTo: "o2", dispatch: { taskId: "t-old", roleName: "ERP", mode: "new" } },
    { id: "dv", role: "assistant", text: "—— 新对话 ——", ts: "2026-11-08T09:00:00Z", divider: true },
    { id: "or", role: "assistant", text: "旧任务办完了", ts: "2026-11-08T09:05:00Z", replyTo: "o2", reportFor: "ob", report: { taskId: "t-old", roleName: "ERP", outcome: "done" } },
    { id: "n1", role: "user", text: "新问题", ts: "2026-11-08T09:10:00Z" },
    { id: "dv2", role: "assistant", text: "—— 新对话 ——", ts: "2026-11-08T10:00:00Z", divider: true },
  ] };
  const { AssistantView } = await import("./AssistantView.tsx");
  const { pollAssistant } = await import("./store.ts");
  const root = document.createElement("div"); document.body.appendChild(root);
  await act(() => render(h(AssistantView, { itemId: "assistant" }), root));
  await act(async () => { await pollAssistant(); await sleep(20); });
  for (let i = 0; i < 100 && !root.querySelector('[data-key="n1"]'); i++) await act(async () => { await sleep(20); });

  // 头牌不再放置与「新开事卡」混淆的「新对话」按钮，也不会渲染把卡片墙清空的分隔线
  expect(root.querySelector('[data-act="new-conversation"]')).toBeNull();
  expect(root.querySelector(".nx-as-divider")).toBeNull();
  expect(root.querySelector(".nx-welcome-card")).toBeNull();
  expect(root.querySelector(".nx-as-hero-stats")).not.toBeNull();

  // 即使 thread.jsonl 末尾有 divider:true，活跃卡片在上方展开，已收口委托折入「已收口委托」且点开完整可见
  const keys = () => [...root.querySelectorAll(".nx-as-block")].map((b) => b.getAttribute("data-key"));
  expect(keys()).toEqual(["n1"]);
  const settledToggle = root.querySelector<HTMLButtonElement>('[data-act="toggle-settled"]')!;
  expect(settledToggle.textContent).toContain("2");
  await act(async () => { settledToggle.click(); await sleep(0); });
  expect(keys()).toEqual(["n1", "o2", "o1"]);
  expect(root.querySelector('[data-key="o2"]')!.textContent).toContain("旧任务办完了");

  // 点「新开事卡」展开编辑器，再点侧栏「主对话」派发 nx-assistant-home 立即收起编辑器回到默认卡片墙首页
  await act(async () => { (root.querySelector('[data-act="new-card"]') as HTMLButtonElement).click(); await sleep(0); });
  expect(root.querySelector(".nx-bento-composer")).not.toBeNull();
  await act(async () => { window.dispatchEvent(new (window as any).CustomEvent("nx-assistant-home")); await sleep(0); });
  expect(root.querySelector(".nx-bento-composer")).toBeNull();

  render(null, root);
  CUR = ST;
});

test("主助手就地操作指定轮次与熔断，恢复后保留输入草稿", async () => {
  const { AssistantView } = await import("./AssistantView.tsx");
  const { refreshAssistant } = await import("./store.ts");
  const root = document.createElement("div"); document.body.appendChild(root);
  CUR = { messages: ST.messages, busy: ["outside-window"],
    control: { queued: [{ queueId: "queue-a", messageId: "outside-window" }], stalled: { commandId: "old-turn" } },
    breaker: { status: "paused", incidentId: "incident-a", reason: "登录认证失效", retryAt: null },
  };
  const button = (label: string) => [...root.querySelectorAll("button")].find((b) => b.textContent?.trim() === label)!;
  const click = (label: string) => act(async () => { button(label).click(); await sleep(0); });
  posts.length = 0;
  onPost = (url, body) => {
    if (url === "/api/assistant/control" && body.action === "withdraw") CUR = { ...CUR, busy: [], control: { ...CUR.control, queued: [] } };
    if (url === "/api/assistant/control" && body.action === "resolve") CUR = { ...CUR, control: { queued: [] } };
    if (url === "/api/action" && body.incidentId === "incident-a") CUR = { ...CUR, breaker: undefined };
  };
  try {
    await act(() => render(h(AssistantView, { itemId: "assistant" }), root));
    await act(async () => { await refreshAssistant(); });
    expect(root.textContent).toContain("登录认证失效");
    expect(root.querySelector(".nx-live-line")).toBeNull();
    expect(button("停止本轮")).toBeUndefined();
    const input = root.querySelector("textarea")!;
    input.value = "保留的草稿";
    expect((root.querySelector(".nx-send") as HTMLButtonElement).disabled).toBe(true);
    await click("撤回排队消息");
    await click("结束等待");
    expect(posts.map(({ body }) => body)).toEqual([{ action: "withdraw", target: "queue-a" }]);
    await click("确认结束等待");
    await click("恢复后台 AI");
    expect(root.textContent).toContain("排队的消息可能接着发送");
    await click("确认恢复");
    expect(posts).toEqual([
      { url: "/api/assistant/control", body: { action: "withdraw", target: "queue-a" } },
      { url: "/api/assistant/control", body: { action: "resolve", target: "old-turn", confirm: "MARK_UNKNOWN_OUTCOME" } },
      { url: "/api/action", body: { action: "breaker-reset", incidentId: "incident-a" } },
    ]);
    expect(root.querySelector('[data-kind="breaker"]')).toBeNull();
    expect((root.querySelector(".nx-send") as HTMLButtonElement).disabled).toBe(false);
    expect(input.value).toBe("保留的草稿");
    CUR = { ...CUR, control: { queued: [], active: { commandId: "current-turn", sessionId: "org-1", waiting: true } } };
    DECISIONS = [{
      id: "org-1:1", taskId: "org-1", sessionId: "org-1", requestId: "1", runId: "run-1",
      kind: "tool", subject: { toolName: "mcp_agy-fast_fast_batch_search", brief: "mcp_agy-fast_fast_batch_search: Code search" },
      policy: { verdict: "ask", why: "认不出的工具 mcp_agy-fast_fast_batch_search" },
      state: "pending", requestedAt: new Date().toISOString(), rememberLimit: "none",
    }];
    onPost = (url) => {
      if (url === "/api/decisions/org-1%3A1") {
        DECISIONS = [];
        CUR = { ...CUR, control: { queued: [], active: { commandId: "current-turn", sessionId: "org-1", waiting: false } } };
        return new Response(JSON.stringify({ ok: true, decision: { id: "org-1:1", state: "decided", outcome: { by: "human", choice: "allow", at: new Date().toISOString() } } }), { status: 200 });
      }
    };
    await act(async () => { await refreshAssistant(); });
    await act(async () => { await sleep(20); });
    expect(root.textContent).toContain("本轮等待你决定");
    const dock = root.querySelector(".nx-dock");
    expect(dock).not.toBeNull();
    expect(dock!.textContent).toContain("mcp_agy-fast_fast_batch_search");
    await act(async () => { (dock!.querySelector('[data-act="allow"]') as HTMLButtonElement).click(); await sleep(20); });
    expect(posts.some((p) => p.url === "/api/decisions/org-1%3A1" && p.body.choice === "allow")).toBe(true);
    expect(root.querySelector(".nx-dock")).toBeNull();
    await click("停止本轮");
    expect(posts.at(-1)).toEqual({ url: "/api/assistant/control", body: { action: "stop", target: "current-turn" } });
    expect(button("停止本轮").disabled).toBe(true);
  } finally { render(null, root); root.remove(); onPost = undefined; DECISIONS = []; CUR = ST; }
});

test("一件事一张卡：并行多件事时点卡片「接着说」挂载引用条、发送带 threadId 归入原卡片，前序收口轮自动折叠且可展开", async () => {
  const { AssistantView } = await import("./AssistantView.tsx");
  const { pollAssistant } = await import("./store.ts");
  CUR = {
    messages: [
      { id: "m1", role: "user", text: "ownward 手头事项是如何筛选出来的，放侧边栏加二级分类更丝滑？", ts: "2026-11-30T03:45:00Z" },
      { id: "a1", role: "assistant", text: "目前走了 5 道过滤。改成轻量二级折叠分组 + 视角小切换更丝滑，方向对味说一声我就派给 ownward Owner 改。", ts: "2026-11-30T03:53:00Z", replyTo: "m1" },
      { id: "m2", role: "user", text: "绘制新版图标", ts: "2026-11-30T04:00:00Z" },
      { id: "a2", role: "assistant", text: "已交给 ownward Owner", ts: "2026-11-30T04:01:00Z", replyTo: "m2", dispatch: { taskId: "t-icon", roleName: "ownward Owner", mode: "new" } },
      { id: "r2", role: "assistant", text: "四套图标方案已完成预览页。", ts: "2026-11-30T05:37:00Z", replyTo: "m2", reportFor: "a2", report: { taskId: "t-icon", roleName: "ownward Owner", outcome: "done" } },
    ],
  };
  posts.length = 0;
  const root = document.createElement("div"); document.body.appendChild(root);
  try {
    await act(() => render(h(AssistantView, { itemId: "assistant" }), root));
    for (let i = 0; i < 100 && root.querySelectorAll(".nx-as-block").length < 2; i++) await act(async () => { await sleep(20); });
    await act(async () => { await pollAssistant(); await sleep(10); });

    const card1 = root.querySelector('[data-key="m1"]')!;
    const contBtn = card1.querySelector<HTMLButtonElement>('[data-act="continue-thread"]')!;
    expect(contBtn).not.toBeNull();
    await act(() => { contBtn.click(); });

    // 输入框上方挂载「正在续」引用条，卡片高亮 data-continuing
    expect(card1.getAttribute("data-continuing")).toBe("true");
    const banner = root.querySelector(".nx-as-replying")!;
    expect(banner).not.toBeNull();
    expect(banner.textContent).toContain("ownward 手头事项是如何筛选出来的");

    // 不用复制原话，直接输入「可以开始改」发送
    const ta = root.querySelector("textarea")!;
    ta.value = "可以开始改";
    ta.dispatchEvent(new Event("input", { bubbles: true }));
    await act(async () => { (root.querySelector(".nx-send") as HTMLButtonElement).click(); await sleep(30); });

    const sent = posts.filter((p) => p.url.startsWith("/api/assistant/send"));
    expect(sent).toHaveLength(1);
    expect(sent[0].body).toMatchObject({ text: "可以开始改", threadId: "m1" });
    expect(root.querySelector(".nx-as-replying")).toBeNull();

    // 续聊派工回来：m1 进入活跃区并留在展开态（前序收口轮自动折叠），m2 归入「已收口委托」，展开后总共仍是 2 张卡（不裂成第 3 张）
    CUR = {
      messages: [
        ...CUR.messages,
        { id: "m1-go", role: "user", text: "可以开始改", ts: "2026-11-30T06:39:00Z", threadId: "m1" },
        { id: "a1-go", role: "assistant", text: "已开任务交给 ownward Owner", ts: "2026-11-30T06:48:00Z", replyTo: "m1-go", threadId: "m1", dispatch: { taskId: "20261130-qqdo", roleName: "ownward Owner", mode: "new" } },
      ],
    };
    await act(async () => { await pollAssistant(); await sleep(20); });
    const settledBtn = root.querySelector<HTMLButtonElement>('[data-act="toggle-settled"]');
    if (settledBtn) await act(() => { settledBtn.click(); });
    const blocks = [...root.querySelectorAll(".nx-as-block")];
    expect(blocks.map((b) => b.getAttribute("data-key"))).toEqual(["m1", "m2"]);
    const updated = root.querySelector('[data-key="m1"]')!;
    expect(updated.querySelector(".nx-as-rounds")?.textContent).toContain("2");
    const fold = updated.querySelector<HTMLButtonElement>(".nx-as-turn-fold")!;
    expect(fold).not.toBeNull();
    expect(fold.textContent).toContain("ownward 手头事项是如何筛选出来的");
    expect(updated.textContent).toContain("可以开始改");
    expect(updated.querySelector(".nx-as-card")?.textContent).toContain("ownward Owner");

    // 点开前序折叠轮可查看完整首轮方案
    await act(() => { fold.click(); });
    expect(updated.querySelector(".nx-as-turn-fold")).toBeNull();
    expect(updated.textContent).toContain("目前走了 5 道过滤");
  } finally { render(null, root); root.remove(); CUR = ST; }
});

test("单卡专注视图（itemId=as:<key>）：只渲染当前事卡的多轮对话与底部常驻输入框，不铺其余卡片墙", async () => {
  const { AssistantView } = await import("./AssistantView.tsx");
  const { pollAssistant } = await import("./store.ts");
  CUR = {
    messages: [
      { id: "c1", role: "user", text: "先讨论一下侧栏如何统一收口未派工的讨论卡", ts: "2026-12-01T10:00:00Z" },
      { id: "ca1", role: "assistant", text: "建议采用单卡专注视图加底部常驻输入框。", ts: "2026-12-01T10:01:00Z", replyTo: "c1" },
      { id: "c2", role: "user", text: "另一张不相关的卡片", ts: "2026-12-01T10:02:00Z" },
      { id: "ca2", role: "assistant", text: "另一张卡的答复", ts: "2026-12-01T10:03:00Z", replyTo: "c2" },
    ],
  };
  posts.length = 0;
  const root = document.createElement("div"); document.body.appendChild(root);
  try {
    await act(() => render(h(AssistantView, { itemId: "as:c1" }), root));
    await act(async () => { await pollAssistant(); await sleep(20); });

    // 只渲染 c1 单卡专注结构，不渲染 Bento 双栏墙与 c2
    expect(root.querySelector(".nx-as-focus")).not.toBeNull();
    expect(root.querySelector(".nx-bento-grid")).toBeNull();
    expect(root.querySelector(".nx-head")).toBeNull();
    const block = root.querySelector('.nx-as-block[data-focus="true"]')!;
    expect(block).not.toBeNull();
    expect(block.getAttribute("data-key")).toBe("c1");
    expect(block.textContent).toContain("建议采用单卡专注视图加底部常驻输入框");
    expect(root.textContent).not.toContain("另一张不相关的卡片");

    // 底部输入框常驻就绪，发送自动携带 threadId="c1"
    const ta = root.querySelector("textarea")!;
    expect(ta).not.toBeNull();
    ta.value = "好，按单卡专注方案落地";
    ta.dispatchEvent(new Event("input", { bubbles: true }));
    await act(async () => { (root.querySelector(".nx-send") as HTMLButtonElement).click(); await sleep(30); });

    const sent = posts.filter((p) => p.url.startsWith("/api/assistant/send"));
    expect(sent).toHaveLength(1);
    expect(sent[0].body).toMatchObject({ text: "好，按单卡专注方案落地", threadId: "c1" });

    // 顶栏提供「标为已读」，点击调 /api/assistant/archive 同步归档
    const archiveBtn = root.querySelector<HTMLButtonElement>('[data-act="card-archive"]')!;
    expect(archiveBtn).not.toBeNull();
    await act(async () => { archiveBtn.click(); await sleep(20); });
    expect(posts.some((p) => p.url === "/api/assistant/archive" && p.body.threadId === "c1" && p.body.archived === true)).toBe(true);
  } finally { render(null, root); root.remove(); CUR = ST; }
});

test("新卡和专注卡内选模型只随本轮发送，下一份草稿跟随侧栏", async () => {
  const { ActiveEnginePill } = await import("../ActiveEnginePill.tsx");
  const { daemonState } = await import("../state.ts");
  const { AssistantView } = await import("./AssistantView.tsx");
  const { pollAssistant } = await import("./store.ts");
  const previous = daemonState.value;
  const global = { provider: "agy", model: "gemini-4-carbon", effort: "high" };
  daemonState.value = { ...previous, activeEngine: global } as typeof previous;
  const root = document.createElement("div"); document.body.appendChild(root);
  const mount = async (itemId: string) => {
    await act(() => render(h("div", {}, h(ActiveEnginePill, {}), h(AssistantView, { key: itemId, itemId })), root));
    await act(async () => { await pollAssistant(); await sleep(10); });
  };
  const click = async (el: Element | null) => { expect(el).toBeTruthy(); await act(async () => { (el as HTMLElement).click(); await sleep(5); }); };
  try {
    posts.length = 0;
    for (const threadId of [undefined, "u2"]) {
      await mount(threadId ? `as:${threadId}` : "assistant");
      if (!threadId) await click(root.querySelector('[data-act="new-card"]'));
      await click(root.querySelector(".nx-etp-trigger"));
      await click([...root.querySelectorAll('[role="tab"]')].find(el => el.textContent === "Claude")!);
      // 档位栏不渲染笼统的「默认」，直接展示真实标识
      const effLabels = [...root.querySelectorAll(".nx-etp-eff")].map((el) => el.textContent);
      expect(effLabels).toEqual(["low", "medium", "high", "xhigh", "max"]);
      await click(root.querySelector('.nx-etp-eff[title="low"]'));
      await click([...root.querySelectorAll('[role="option"]')].find(el => el.textContent?.includes("sonnet"))!);
      expect(root.querySelector(".nx-etp-trigger")?.textContent).toContain("sonnet");
      expect(root.querySelector(".nx-sb-engine")?.textContent).toContain("AGY");
      const input = root.querySelector("textarea")!;
      input.value = "按这个模型执行"; input.dispatchEvent(new Event("input", { bubbles: true }));
      await click(root.querySelector(".nx-send"));
      expect(posts.filter(p => p.url === "/api/assistant/send").at(-1)?.body).toMatchObject({
        text: "按这个模型执行", ...(threadId && { threadId }), engine: { provider: "claude", model: "sonnet", effort: "low" },
      });
      expect(daemonState.value?.activeEngine).toEqual(global);
      if (!threadId) {
        await click(root.querySelector('[data-act="new-card"]'));
        expect(root.querySelector(".nx-etp-trigger")?.textContent).toContain("AGY");
      }
    }
    expect(posts.some(p => p.url === "/api/engine/active")).toBe(false);
  } finally { render(null, root); root.remove(); daemonState.value = previous; }
});

test("主助手 waiting=true 但暂未拿到 pending Decision 时显示降级提示和刷新按钮，补拉到审批后切回请求坞", async () => {
  const { AssistantView } = await import("./AssistantView.tsx");
  const { refreshAssistant } = await import("./store.ts");
  const root = document.createElement("div"); document.body.appendChild(root);
  try {
    DECISIONS = [];
    CUR = { ...ST, control: { queued: [], active: { commandId: "wait-no-dec", sessionId: "org-miss", waiting: true } } };
    await act(() => render(h(AssistantView, { itemId: "assistant" }), root));
    await act(async () => { await refreshAssistant(); });
    await act(async () => { await sleep(30); });

    const notice = root.querySelector('[data-kind="active-turn"]');
    expect(notice).not.toBeNull();
    expect(notice!.getAttribute("data-missing-decision")).toBe("true");
    expect(notice!.textContent).toContain("审批卡尚未就绪");
    expect(root.querySelector(".nx-dock")).toBeNull();

    // 后端补出 pending Decision 后，点击「刷新审批」立即切出真实请求坞并收起降级提示
    DECISIONS = [{
      id: "org-miss:run-2:1", taskId: "org-miss", sessionId: "org-miss", requestId: "run-2:1", runId: "run-2",
      kind: "tool", subject: { toolName: "Read", brief: "Read: /vault/README.md" },
      policy: { verdict: "ask", why: "需要确认" },
      state: "pending", requestedAt: new Date().toISOString(), rememberLimit: "none",
    }];
    const refreshBtn = [...root.querySelectorAll("button")].find((b) => b.textContent?.trim() === "刷新审批") as HTMLButtonElement | undefined;
    expect(refreshBtn).toBeTruthy();
    await act(async () => { refreshBtn!.click(); await sleep(30); });

    expect(root.querySelector(".nx-dock")).not.toBeNull();
    expect(root.querySelector(".nx-dock")!.textContent).toContain("/vault/README.md");
    expect(root.querySelector('[data-kind="active-turn"]')?.getAttribute("data-missing-decision")).toBeNull();
  } finally { render(null, root); root.remove(); DECISIONS = []; CUR = ST; }
});

test("Shift 定时异常/告警卡默认跨栏展开、标红显示异常原因、带直达例行会话按钮且不误显「较早的一问」", async () => {
  const { AssistantView } = await import("./AssistantView.tsx");
  const { refreshAssistant } = await import("./store.ts");
  const root = document.createElement("div"); document.body.appendChild(root);
  try {
    CUR = {
      messages: [
        {
          id: "sh-err-1",
          role: "assistant",
          ts: "2026-12-05T02:15:00Z",
          error: true,
          text: "⚠️ 定时异常 · 记忆整理员（工作）\n拉取飞书文档超时",
          shift: { jobId: "work-daily-curator", jobName: "记忆整理员（工作）", taskId: "20261205-sh9", status: "error" },
        },
        ...ST.messages,
      ],
    };
    await act(() => render(h(AssistantView, { itemId: "assistant" }), root));
    await act(async () => { await refreshAssistant(); });
    await act(async () => { await sleep(30); });

    const card = root.querySelector('[data-key="sh-err-1"]')!;
    expect(card).not.toBeNull();
    expect(card.getAttribute("data-state")).toBe("bad");
    expect(card.getAttribute("data-expanded")).toBe("true");
    expect(card.textContent).not.toContain("较早的一问（已不在最近的记录里）");
    expect(card.querySelector('.nx-alert[data-kind="error"]')?.textContent).toContain("拉取飞书文档超时");
    expect(card.textContent).toContain("打开完整会话 ›");
    expect(card.querySelector('[data-act="card-archive"]')).not.toBeNull();
  } finally { render(null, root); root.remove(); CUR = ST; }
});
