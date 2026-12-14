// 主助手对话冒烟（happy-dom）：消息用 work/ChatView 同一套「22px 方头像 + 正文包裹层」（DESIGN §6），
// 派发卡 / 选角色卡收在包裹层里、在正文下面——不是 .nx-msg 的直接子元素。
// 2026-11-05 生产实撞：W6 C 块把 .nx-msg 改成横向 flex（头像 + 包裹层）后，这里还是 who / 正文 / 派发卡三个平铺，
// 派发卡把正文挤成一列单字。和 work/dom-smoke.test.ts 一样往 globalThis 装整套 DOM，verify.sh 单独一个进程跑。
import { expect, test } from "bun:test";
import type { AssistantState } from "../types.ts";
import { useDomHarness } from "../../test/dom-harness.ts";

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
const ONBOARDING_WELCOME = {
  ok: true,
  state: { completedAt: "2026-12-08T00:00:00Z", dismissedAt: null },
  existingRolesCount: 2,
  clis: [
    { id: "agy", label: "Antigravity", enabled: true, installed: true, bin: "/usr/local/bin/agy", canAutoInstall: false, installCmd: "agy", loginCmd: "agy auth login" },
    { id: "claude", label: "Claude Code", enabled: true, installed: true, bin: "/usr/local/bin/claude", canAutoInstall: true, installCmd: "claude", loginCmd: "claude" },
    { id: "codex", label: "Codex", enabled: true, installed: true, bin: "/usr/local/bin/codex", canAutoInstall: true, installCmd: "codex", loginCmd: "codex login" },
    { id: "codebuddy", label: "CodeBuddy", enabled: true, installed: true, bin: "/usr/local/bin/codebuddy", canAutoInstall: true, installCmd: "codebuddy", loginCmd: "codebuddy" },
    { id: "pi", label: "pi", enabled: false, installed: false, bin: null, canAutoInstall: true, installCmd: "pi", loginCmd: "pi auth login" },
  ],
  projects: [],
  totalSessions: 0,
};
const posts: { url: string; body: any }[] = [];
let onPost: ((url: string, body: any) => Response | void) | undefined;

const { h, render, act, until, sleep } = useDomHarness({
  url: "http://127.0.0.1:4517/?tab=work&item=assistant",
  routes: {
    "/api/assistant": () => CUR,
    "/api/decisions": () => DECISIONS,
    "/api/providers/catalog": CATALOG,
    "/api/onboarding/state": ONBOARDING_WELCOME,
  },
  fetch: ({ url, path, method, body }) => {
    if (method === "POST") {
      const b = body ?? {};
      posts.push({ url, body: b });
      const result = onPost?.(url, b);
      if (result) return result;
    }
    if (path.startsWith("/api/work/items")) return { items: [], columns: { "needs-you": 0, running: 0, done: 0 }, generatedAt: "" };
    return undefined;
  },
});

test("方案 B 掌柜案头与 Bento 卡片：无底部常驻输入框、按钮首格开卡；等你拍板默认展开、已收口折进「已收口委托」，展开后方头像 + 包裹层 + 结论卡结构完整", async () => {
  const { AssistantView } = await import("./AssistantView.tsx");
  const root = document.createElement("div"); document.body.appendChild(root);
  await act(() => render(h(AssistantView, { itemId: "assistant" }), root));
  await until(() => root.querySelector(".nx-as-block"));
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
  await until(() => root.querySelector(".nx-as-cons"));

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
  await until(() => root.querySelector('[data-key="u9"]'));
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
  await until(() => root.querySelector(".nx-as-q"));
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
  await until(() => root.querySelector('[data-key="n1"]'));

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
    await until(() => root.querySelectorAll(".nx-as-block").length >= 2);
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

    // 续聊派工回来：m1 留在原位置（不把正在交互的卡原地踢走），并出现「按状态重排」按钮；手动点重排后按最新状态排到前面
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
    expect(blocks.map((b) => b.getAttribute("data-key"))).toEqual(["m2", "m1"]);
    const reorderBtn = root.querySelector<HTMLButtonElement>('[data-act="reorder-cards"]');
    expect(reorderBtn).not.toBeNull();
    await act(() => { reorderBtn!.click(); });
    expect([...root.querySelectorAll(".nx-as-block")].map((b) => b.getAttribute("data-key"))).toEqual(["m1", "m2"]);
    expect(root.querySelector('[data-act="reorder-cards"]')).toBeNull();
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

test("通知跳入主助手事卡（itemId=as:<子轮消息或新卡ID>）：支持子消息反查所属事卡并在缓存未命中时自动补拉", async () => {
  const { AssistantView } = await import("./AssistantView.tsx");
  const { assistant, pollAssistant } = await import("./store.ts");
  CUR = {
    messages: [
      { id: "root-card", role: "user", text: "排查线上通知断点", ts: "2026-12-07T09:00:00Z" },
      { id: "reply-1", role: "assistant", text: "正在查", ts: "2026-12-07T09:01:00Z", replyTo: "root-card" },
      { id: "turn-2", role: "user", text: "顺便看下 macOS", ts: "2026-12-07T09:02:00Z", threadId: "root-card" },
      { id: "reply-2", role: "assistant", text: "macOS 侧也定位到了", ts: "2026-12-07T09:03:00Z", replyTo: "turn-2", threadId: "root-card" },
    ],
  };
  // 模拟本地缓存还是旧状态，尚未轮询到新卡 root-card
  assistant.value = { messages: [] } as any;
  const root = document.createElement("div"); document.body.appendChild(root);
  try {
    await act(() => render(h(AssistantView, { itemId: "as:reply-2" }), root));
    await act(async () => { await sleep(40); });
    const block = root.querySelector('.nx-as-block[data-focus="true"]');
    expect(block).not.toBeNull();
    expect(block?.getAttribute("data-key")).toBe("root-card");
    expect(block?.textContent).toContain("macOS 侧也定位到了");
  } finally {
    await pollAssistant().catch(() => {});
    render(null, root); root.remove(); CUR = ST;
  }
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

test("Shift 定时异常卡（bad/定时任务执行出错）与业务告警卡（warn/定时任务报告异常）分态展示、不重复标题前缀且均支持收口与打开原会话", async () => {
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
        {
          id: "sh-alert-1",
          role: "assistant",
          ts: "2026-12-08T02:15:55Z",
          error: true, // 兼容历史带 error: true 的 status="alert" 记录
          text: "⚠️ 定时告警 · 记忆整理员（工作）｜每日归档与日会周表草稿\n飞书授权已过期，**无法同步议程**。",
          shift: { jobId: "work-daily-curator", jobName: "记忆整理员（工作）｜每日归档与日会周表草稿", taskId: "20261208-jaew", status: "alert" },
        },
        ...ST.messages,
      ],
    };
    await act(() => render(h(AssistantView, { itemId: "assistant" }), root));
    await act(async () => { await refreshAssistant(); });
    await act(async () => { await sleep(30); });

    const errCard = root.querySelector('[data-key="sh-err-1"]')!;
    expect(errCard).not.toBeNull();
    expect(errCard.getAttribute("data-state")).toBe("bad");
    expect(errCard.getAttribute("data-expanded")).toBe("true");
    expect(errCard.querySelector(".nx-as-st")?.textContent).toBe("定时任务执行出错");
    expect(errCard.querySelector(".nx-as-shift-title")?.textContent).toBe("记忆整理员（工作）");
    expect(errCard.textContent).not.toContain("较早的一问（已不在最近的记录里）");
    const errBox = errCard.querySelector('.nx-alert[data-kind="error"]')!;
    expect(errBox.textContent).toBe("拉取飞书文档超时");
    expect(errBox.textContent).not.toContain("⚠️ 定时异常");
    expect(errCard.textContent).toContain("打开完整会话 ›");
    expect(errCard.querySelector('[data-act="card-archive"]')).not.toBeNull();

    const alertCard = root.querySelector('[data-key="sh-alert-1"]')!;
    expect(alertCard).not.toBeNull();
    expect(alertCard.getAttribute("data-state")).toBe("warn");
    expect(alertCard.getAttribute("data-expanded")).toBe("true");
    expect(alertCard.querySelector(".nx-as-st")?.textContent).toBe("定时任务报告异常");
    expect(alertCard.querySelector(".nx-as-shift-title")?.textContent).toBe("记忆整理员（工作）｜每日归档与日会周表草稿");
    expect(alertCard.querySelector('.nx-alert[data-kind="error"]')).toBeNull();
    const warnBox = alertCard.querySelector('.nx-alert[data-kind="warning"]')!;
    expect(warnBox).not.toBeNull();
    expect(warnBox.textContent).toContain("飞书授权已过期");
    expect(warnBox.textContent).not.toContain("⚠️ 定时告警");
    expect(warnBox.querySelector("strong")?.textContent).toBe("无法同步议程");
    expect(alertCard.textContent).toContain("打开完整会话 ›");
    expect(alertCard.querySelector('[data-act="card-archive"]')).not.toBeNull();

    await act(() => render(h(AssistantView, { itemId: "as:sh-alert-1" }), root));
    const header = root.querySelector(".nx-as-focus-head")!;
    expect(header.querySelector(".nx-as-st")?.textContent).toBe("定时任务报告异常");
    expect(header.querySelector(".nx-head-time")?.textContent).toContain("收到");
  } finally { render(null, root); root.remove(); CUR = ST; }
});

test("主助手用户消息附带文件附件时，展示文件名与大小芯片", async () => {
  const { AssistantView } = await import("./AssistantView.tsx");
  const { refreshAssistant } = await import("./store.ts");
  const root = document.createElement("div"); document.body.appendChild(root);
  try {
    CUR = {
      messages: [
        {
          id: "u-file-1",
          role: "user",
          ts: "2026-12-07T12:00:00Z",
          text: "按这份文档调整设计",
          uploadScope: "sent-11111111-2222-3333-4444-555555555555",
          uploads: [{ name: "design.pdf", bytes: 2048 }],
        },
        { id: "a-file-1", role: "assistant", ts: "2026-12-07T12:00:05Z", replyTo: "u-file-1", text: "收到，正在看。" },
      ],
    };
    await act(() => render(h(AssistantView, { itemId: "assistant" }), root));
    await act(async () => { await refreshAssistant(); });
    await act(async () => { await sleep(30); });
    const card = root.querySelector('[data-key="u-file-1"]')!;
    expect(card).not.toBeNull();
    const expandBtn = card.querySelector<HTMLElement>('[data-act="expand-card"]');
    if (expandBtn) await act(async () => { expandBtn.click(); await sleep(20); });
    const chips = [...card.querySelectorAll(".nx-as-files .nx-file-chip")];
    expect(chips).toHaveLength(1);
    expect(chips[0].textContent).toContain("design.pdf");
    expect(chips[0].textContent).toContain("2KB");
  } finally { render(null, root); root.remove(); CUR = ST; }
});

test("主助手卡片稳定性回归：点未读新结论展开不跳序；后台状态变更不自动折叠也不踢跑卡片；点「按状态重排」才重排", async () => {
  const { AssistantView } = await import("./AssistantView.tsx");
  const { pollAssistant } = await import("./store.ts");
  const root = document.createElement("div"); document.body.appendChild(root);
  try {
    // 准备 3 张卡：c-ask（待拍板，默认展开）、c-new1（未读新结论，默认收起）、c-new2（未读新结论，时间更早）
    localStorage.setItem("ownward-assistant-seen", "2026-12-07T08:00:00Z");
    CUR = {
      messages: [
        { id: "c-ask", role: "user", text: "选一个发布窗口", ts: "2026-12-07T07:00:00Z" },
        { id: "c-ask-a", role: "assistant", text: "请选角色", ts: "2026-12-07T07:01:00Z", replyTo: "c-ask", ask: { instruction: "选谁", options: [{ roleId: "erp", name: "ERP" }] } },
        { id: "c-new1", role: "user", text: "检查构建日志", ts: "2026-12-07T09:00:00Z" },
        { id: "c-new1-d", role: "assistant", text: "已派出", ts: "2026-12-07T09:01:00Z", replyTo: "c-new1", dispatch: { taskId: "t-n1", mode: "new" } },
        { id: "c-new1-r", role: "assistant", text: "构建正常", ts: "2026-12-07T09:10:00Z", replyTo: "c-new1", reportFor: "c-new1-d", report: { taskId: "t-n1", outcome: "done" } },
        { id: "c-new2", role: "user", text: "核对版本说明", ts: "2026-12-07T08:30:00Z" },
        { id: "c-new2-d", role: "assistant", text: "已派出", ts: "2026-12-07T08:31:00Z", replyTo: "c-new2", dispatch: { taskId: "t-n2", mode: "new" } },
        { id: "c-new2-r", role: "assistant", text: "说明已齐", ts: "2026-12-07T08:40:00Z", replyTo: "c-new2", reportFor: "c-new2-d", report: { taskId: "t-n2", outcome: "done" } },
      ],
      resolvedAsks: [],
    };
    await act(() => render(h(AssistantView, { itemId: "assistant" }), root));
    await act(async () => { await pollAssistant(); await sleep(20); });
    const keys = () => [...root.querySelectorAll(".nx-as-block")].map((b) => b.getAttribute("data-key"));
    expect(keys()).toEqual(["c-ask", "c-new1", "c-new2"]);
    expect(root.querySelector('[data-key="c-ask"]')?.getAttribute("data-expanded")).toBe("true");
    expect(root.querySelector('[data-key="c-new1"]')?.getAttribute("data-expanded")).toBe("false");

    // 1. 点击展开 c-new1（仅清本地新结论角标，不静默写服务端已读）：c-new1 留在原位，不掉到 c-new2 后面
    const expandBtn = root.querySelector<HTMLElement>('[data-key="c-new1"] [data-act="expand-card"]')!;
    await act(async () => { expandBtn.click(); await sleep(10); });
    expect(keys()).toEqual(["c-ask", "c-new1", "c-new2"]);
    expect(root.querySelector('[data-key="c-new1"]')?.getAttribute("data-expanded")).toBe("true");
    expect(root.querySelector('[data-act="reorder-cards"]')).not.toBeNull();

    // 2. 后台轮询把 c-ask 标为已处理（ask → done），且给 c-new2 追加了新异常（done → bad）：
    //    既不踢跑顺序，也不突然把 c-ask 自动折叠或把 c-new2 自动展开打乱布局
    CUR = {
      ...CUR,
      resolvedAsks: ["c-ask-a"],
      messages: [
        ...CUR.messages,
        { id: "c-new2-err", role: "assistant", text: "补充推送失败", ts: "2026-12-07T09:20:00Z", replyTo: "c-new2", error: true },
      ],
    };
    await act(async () => { await pollAssistant(); await sleep(20); });
    expect(keys()).toEqual(["c-ask", "c-new1", "c-new2"]);
    expect(root.querySelector('[data-key="c-ask"]')?.getAttribute("data-expanded")).toBe("true");
    expect(root.querySelector('[data-key="c-new2"]')?.getAttribute("data-expanded")).toBe("false");

    // 3. 点击「按状态重排」后，按最新状态（c-new2 异常 > c-new1 / c-ask）重排
    await act(async () => { root.querySelector<HTMLButtonElement>('[data-act="reorder-cards"]')!.click(); await sleep(10); });
    expect(keys()).toEqual(["c-new2", "c-new1", "c-ask"]);
  } finally {
    localStorage.removeItem("ownward-assistant-seen");
    render(null, root); root.remove(); CUR = ST;
  }
});

test("主助手展开事卡、点追问或点派发卡打开完整会话均不静默标已读；仅显式点「完成」才调用 /api/work/items/seen", async () => {
  const { AssistantView } = await import("./AssistantView.tsx");
  const { refreshAssistant } = await import("./store.ts");
  const { workItems } = await import("../state/work.ts");
  const { resetRouteForTests } = await import("../router.ts");
  const root = document.createElement("div"); document.body.appendChild(root);
  const prevWork = workItems.value;
  try {
    CUR = ST;
    workItems.value = {
      items: [{
        id: "20261104-ops1", kind: "task", title: "写入文档", headline: "写入目标飞书文档",
        who: { roleName: "业务运营", project: "ops" }, column: "done", seen: false, fresh: true,
        failed: false, pending: 0, reason: "", acts: ["seen"], nodes: [], lastAt: Date.parse("2026-11-04T08:29:00Z"),
        links: { sessionId: "20261104-ops1" },
      } as any],
      columns: { "needs-you": 0, running: 0, done: 1 },
      generatedAt: "2026-11-04T08:30:00Z",
    };
    await act(() => render(h(AssistantView, { itemId: "assistant" }), root));
    await act(async () => { await refreshAssistant(); });
    await act(async () => { await sleep(30); });

    posts.length = 0;
    // 1) 展开事卡：不静默标已读
    await act(async () => { (root.querySelector('[data-key="u1"] [data-act="expand-card"]') as HTMLButtonElement).click(); await sleep(20); });
    expect(posts.some((p) => p.url === "/api/work/items/seen")).toBe(false);
    // 2) 点击「接着这件事说」展开追问框：不静默标已读
    await act(async () => { (root.querySelector('[data-key="u1"] [data-act="continue-thread"]') as HTMLButtonElement).click(); await sleep(20); });
    expect(posts.some((p) => p.url === "/api/work/items/seen")).toBe(false);
    // 3) 点击派发卡跳去完整会话：不静默标已读
    await act(async () => { (root.querySelector('[data-key="u1"] .nx-as-card') as HTMLButtonElement).click(); await sleep(20); });
    expect(posts.some((p) => p.url === "/api/work/items/seen")).toBe(false);
    // 4) 仅显式点击「完成」才调用 /api/work/items/seen 与 /api/assistant/archive
    await act(async () => { (root.querySelector('[data-key="u1"] [data-act="card-archive"]') as HTMLButtonElement).click(); await sleep(30); });
    expect(posts.some((p) => p.url === "/api/work/items/seen" && Array.isArray(p.body?.ids) && p.body.ids.includes("20261104-ops1"))).toBe(true);
    expect(posts.some((p) => p.url === "/api/assistant/archive" && p.body?.threadId === "u1" && p.body?.archived === true)).toBe(true);
  } finally {
    render(null, root);
    root.remove();
    workItems.value = prevWork;
    CUR = ST;
    resetRouteForTests();
  }
});

test("空态主助手：正常态动态展示全部已启用引擎与图片文件副标题；后台 AI 暂停时不误显已就绪，恢复后自动转回就绪态", async () => {
  const { AssistantView } = await import("./AssistantView.tsx");
  const { refreshAssistant } = await import("./store.ts");
  const root = document.createElement("div"); document.body.appendChild(root);
  try {
    // 1) 正常空态
    CUR = { messages: [] };
    await act(() => render(h(AssistantView, { itemId: "assistant" }), root));
    await act(async () => { await refreshAssistant(); });
    await until(() => root.querySelector(".nx-welcome-card")?.getAttribute("data-state") === "ready");

    const composerHd = root.querySelector(".nx-bento-composer-hd")!;
    expect(composerHd.textContent).toContain("支持粘贴或拖入图片和文件");
    const welcome = root.querySelector(".nx-welcome-card") as HTMLElement;
    expect(welcome).not.toBeNull();
    expect(welcome.getAttribute("data-state")).toBe("ready");
    expect(welcome.textContent).toContain("主助手已就绪");
    expect(welcome.textContent).toContain("管理定时任务");
    expect(welcome.textContent).not.toContain("Topic × Master");
    expect(welcome.textContent).not.toContain("总管操盘手");
    expect([...welcome.querySelectorAll(".nx-welcome-cli")].map((el) => el.getAttribute("data-engine"))).toEqual(["agy", "claude", "codex", "codebuddy"]);
    expect(welcome.querySelectorAll('.nx-welcome-cli[data-ok="true"]').length).toBe(4);

    // 2) 后台 AI 暂停态：上方显示熔断提示，下方引导卡同步切换为暂停态、不误显「已就绪」
    CUR = { messages: [], breaker: { status: "paused", incidentId: "brk-empty", reason: "登录认证失效", retryAt: null } };
    await act(async () => { await refreshAssistant(); await sleep(30); });

    expect(root.querySelector('[data-kind="breaker"]')?.textContent).toContain("后台 AI 已暂停");
    const pausedCard = root.querySelector(".nx-welcome-card") as HTMLElement;
    expect(pausedCard.getAttribute("data-state")).toBe("paused");
    expect(pausedCard.textContent).toContain("主助手 · 后台 AI 已暂停");
    expect(pausedCard.textContent).not.toContain("已就绪");
    expect(pausedCard.querySelector('.nx-welcome-cli[data-ok="true"]')).toBeNull();
    expect(pausedCard.querySelectorAll('.nx-welcome-cli[data-paused="true"]').length).toBe(4);

    // 3) 恢复后自动切回就绪态
    CUR = { messages: [] };
    await act(async () => { await refreshAssistant(); await sleep(30); });
    expect(root.querySelector(".nx-welcome-card")?.getAttribute("data-state")).toBe("ready");
  } finally { render(null, root); root.remove(); CUR = ST; }
});

test("主助手进行中展示实时动作、计时、出错计数、流式预览与可展开过程列表", async () => {
  const { AssistantView } = await import("./AssistantView.tsx");
  const { refreshAssistant } = await import("./store.ts");
  const root = document.createElement("div"); document.body.appendChild(root);
  const now = Date.now();
  const iso = (secAgo: number) => new Date(now - secAgo * 1000).toISOString();
  try {
    CUR = {
      messages: [
        { id: "u-live", role: "user", text: "我要另外配置一下 codex，用 magpie 的网关", ts: iso(95) },
      ],
      control: {
        queued: [],
        active: {
          commandId: "cmd-live",
          messageId: "u-live",
          sessionId: "org-live",
          waiting: false,
          startedAt: iso(95),
          lastEventAt: iso(4),
          phase: "tool",
          currentTool: { tool: "Read", detail: "private/roles/domain-toolchain/README.md" },
          stepCount: 3,
          errorCount: 1,
          recentSteps: [
            { tool: "list_roles", at: iso(80) },
            { tool: "Read", detail: "work/projects/magpie/README.md", at: iso(40), error: true },
            { tool: "Read", detail: "private/roles/domain-toolchain/README.md", at: iso(4) },
          ],
          model: "gemini-4-neon",
          effort: "xhigh",
          contextTokens: 172_000,
        },
      },
    };
    await act(() => render(h(AssistantView, { itemId: "as:u-live" }), root));
    await act(async () => { await refreshAssistant(); await sleep(30); });

    const notice = root.querySelector('[data-kind="active-turn"]') as HTMLElement;
    expect(notice).not.toBeNull();
    expect(notice.getAttribute("data-phase")).toBe("tool");
    expect(notice.textContent).toContain("正在查阅记忆");
    expect(notice.textContent).toContain("private/roles/domain-toolchain/README.md");
    expect(notice.textContent).toContain("第 3 步");
    expect(notice.textContent).toContain("1 处出错");
    expect(notice.textContent).toContain("上下文 172k");
    expect(notice.querySelector(".nx-as-turn-steps")).toBeNull();

    // 展开过程列表：看到全部步骤且失败步标红
    await act(() => { (notice.querySelector('[data-act="toggle-turn-steps"]') as HTMLButtonElement).click(); });
    const steps = notice.querySelectorAll(".nx-as-turn-step");
    expect(steps.length).toBe(3);
    expect(steps[1]!.getAttribute("data-error")).toBe("true");
    expect(steps[1]!.textContent).toContain("work/projects/magpie/README.md");

    // 切换到流式生成回复态：展示实时片段预览
    CUR = {
      ...CUR,
      control: {
        queued: [],
        active: {
          ...CUR.control!.active!,
          phase: "responding",
          currentTool: undefined,
          partial: "已交给 本机与工具链（任务 20261208-69df）并行处理",
        },
      },
    };
    await act(async () => { await refreshAssistant(); await sleep(30); });
    expect(notice.textContent).toContain("正在生成回复…");
    expect(notice.querySelector(".nx-as-turn-partial")?.textContent).toContain("本机与工具链");
  } finally { render(null, root); root.remove(); CUR = ST; }
});

test("方案 B+ 双视图同源：全部工作中 / 仅主对话范围切换展示直派角色事卡与独立归档，聚焦页已读不误判为已归档", async () => {
  const { AssistantView } = await import("./AssistantView.tsx");
  const { refreshAssistant } = await import("./store.ts");
  const workState = await import("../state/work.ts");
  const root = document.createElement("div"); document.body.appendChild(root);
  const now = Date.now();
  const prevWork = workState.workItems.value;
  localStorage.removeItem("ownward-v4-desk-scope");
  try {
    CUR = {
      messages: [
        { id: "m1", role: "user", text: "梳理主对话与案头协同", ts: new Date(now - 300_000).toISOString() },
        { id: "ma1", role: "assistant", text: "已整理好三分类与双视图方案。", ts: new Date(now - 240_000).toISOString(), replyTo: "m1" },
      ],
    };
    workState.workItems.value = {
      generatedAt: new Date(now).toISOString(),
      columns: { "needs-you": 1, running: 0, done: 2 },
      items: [
        {
          id: "role-pend",
          kind: "task",
          title: "发布上线放行审批",
          headline: "发布上线放行审批",
          who: { roleId: "owner-internal", roleName: "ownward Owner", project: "internal" },
          column: "needs-you",
          reason: "等你拍板：放行预发布",
          pending: 1,
          nodes: [],
          conclusion: "预发布门禁已全部通过",
          lastAt: now - 60_000,
          links: { sessionId: "role-pend" },
          seen: false,
          fresh: false,
          acts: ["open"],
        },
        {
          id: "role-done",
          kind: "task",
          title: "复核期权墙指标",
          headline: "复核期权墙指标",
          who: { roleId: "owner-ownup", roleName: "Ownup 量化交易", project: "ownup" },
          column: "done",
          reason: "",
          pending: 0,
          nodes: [],
          conclusion: "已核对 NVDA 期权墙点位",
          lastAt: now - 120_000,
          links: { sessionId: "role-done" },
          seen: true,
          fresh: false,
          acts: ["open"],
        },
        {
          id: "pr:o/r#99",
          kind: "pr",
          title: "无关 PR",
          who: { roleName: "", project: "internal" },
          column: "done",
          aged: "pr",
          reason: "请你 Review",
          pending: 0,
          nodes: [],
          conclusion: "",
          lastAt: now - 90_000,
          links: { sessionId: "" },
          seen: false,
          fresh: false,
          acts: ["prLink"],
        },
      ] as any,
    };

    await act(() => render(h(AssistantView, { itemId: "assistant" }), root));
    await act(async () => { await refreshAssistant(); await sleep(30); });

    // 1. 默认「全部工作中」展示主对话事卡 + 2 张直派角色事卡，且 PR 不进入主对话卡片墙；页头使用「主对话」而非「案头」，卡片状态位为短标签不复读长结论
    expect(root.querySelector("#nx-item-title")?.textContent).toContain("主对话");
    expect(root.querySelector("#nx-item-title")?.textContent).not.toContain("案头");
    const scopeAll = root.querySelector<HTMLButtonElement>('[data-desk-scope="all"]')!;
    const scopeAs = root.querySelector<HTMLButtonElement>('[data-desk-scope="assistant"]')!;
    expect(scopeAll.getAttribute("data-on")).toBe("true");
    expect(scopeAll.textContent).toContain("3");
    expect(scopeAs.textContent).toContain("1");
    expect(root.querySelector('.nx-as-block[data-key="m1"]')).not.toBeNull();
    const pendCard = root.querySelector('.nx-as-block[data-work-card="role-pend"]')!;
    expect(pendCard).not.toBeNull();
    expect(pendCard.getAttribute("data-span")).toBe("2");
    expect(pendCard.getAttribute("data-expanded")).toBe("true");
    expect(pendCard.querySelector(".nx-as-st")?.textContent).toBe("待放行");
    const doneCard = root.querySelector('.nx-as-block[data-work-card="role-done"]')!;
    expect(doneCard).not.toBeNull();
    expect(doneCard.querySelector(".nx-as-st")?.textContent).toBe("有结论");
    expect(doneCard.querySelector(".nx-bento-tile-sum")?.textContent).toContain("已核对 NVDA 期权墙点位");
    expect(root.querySelector('[data-work-card="pr:o/r#99"]')).toBeNull();

    // 2. 点直派角色卡上的「归档」按钮走批量 /api/sessions/archive
    posts.length = 0;
    const roleArchBtn = root.querySelector<HTMLButtonElement>('.nx-as-block[data-work-card="role-done"] [data-act="role-card-archive"]')!;
    expect(roleArchBtn).not.toBeNull();
    await act(async () => { roleArchBtn.click(); await sleep(30); });
    expect(posts.some((p) => p.url === "/api/sessions/archive" && Array.isArray(p.body.ids) && p.body.ids.includes("role-done") && !p.body.restore)).toBe(true);

    // 3. 切到「仅主对话」：隐藏角色直派卡并持久化 localStorage
    await act(async () => { scopeAs.click(); await sleep(20); });
    expect(scopeAs.getAttribute("data-on")).toBe("true");
    expect(localStorage.getItem("ownward-v4-desk-scope")).toBe("assistant");
    expect(root.querySelector('.nx-as-block[data-work-card]')).toBeNull();
    expect(root.querySelector('.nx-as-block[data-key="m1"]')).not.toBeNull();

    // 4. 聚焦页 FocusedCardView：已读（seen=true）但未归档的主对话不误显「已归档」横幅；真正归档后才显横幅与恢复按钮
    await act(() => render(h(AssistantView, { itemId: "as:m1" }), root));
    await act(async () => { await sleep(20); });
    expect(root.querySelector(".nx-rw-archived")).toBeNull();
    expect(root.querySelector('[data-act="card-archive"]')).not.toBeNull();

    CUR = { ...CUR, archivedThreads: { m1: new Date(now - 10_000).toISOString() } };
    await act(async () => { await refreshAssistant(); await sleep(20); });
    expect(root.querySelector(".nx-rw-archived")).not.toBeNull();
    expect(root.querySelector('[data-act="focus-restore"]')).not.toBeNull();
    expect(root.querySelector('[data-act="card-unarchive"]')).not.toBeNull();
  } finally {
    localStorage.removeItem("ownward-v4-desk-scope");
    workState.workItems.value = prevWork;
    render(null, root);
    root.remove();
    CUR = ST;
  }
});

test("主卡片归档保护与同步：关联运行中任务禁用归档，失败任务可归档，成功同步更新本地 archivedAt，服务端拒绝（409）时回滚乐观态", async () => {
  const { AssistantView } = await import("./AssistantView.tsx");
  const { refreshAssistant } = await import("./store.ts");
  const workState = await import("../state/work.ts");
  const roleStore = await import("../role-workspace/store.ts");
  const prevWork = workState.workItems.value;
  const prevOnPost = onPost;
  const root = document.createElement("div");
  document.body.appendChild(root);
  const now = Date.now();
  try {
    roleStore.resetArchivedIndexForTests();
    CUR = {
      messages: [
        { id: "c-run", role: "user", text: "跑完一轮后又在侧栏追问的任务", ts: new Date(now - 60_000).toISOString() },
        { id: "a-run", role: "assistant", replyTo: "c-run", text: "已派发", ts: new Date(now - 55_000).toISOString(), dispatch: { taskId: "t-active", roleName: "Owner", mode: "new" } },
        { id: "r-run", role: "assistant", replyTo: "c-run", reportFor: "a-run", text: "首轮完成", ts: new Date(now - 40_000).toISOString(), report: { taskId: "t-active", roleName: "Owner", outcome: "done" } },
        { id: "c-fail", role: "user", text: "退出码 130 的失败会话", ts: new Date(now - 50_000).toISOString() },
        { id: "a-fail", role: "assistant", replyTo: "c-fail", text: "已派发", ts: new Date(now - 48_000).toISOString(), dispatch: { taskId: "t-fail-130", roleName: "Owner", mode: "new" } },
        { id: "r-fail", role: "assistant", replyTo: "c-fail", reportFor: "a-fail", text: "被中断", ts: new Date(now - 30_000).toISOString(), report: { taskId: "t-fail-130", roleName: "Owner", outcome: "interrupted" } },
      ],
    };
    workState.workItems.value = {
      generatedAt: new Date(now).toISOString(),
      columns: { "needs-you": 1, running: 1, done: 0 },
      items: [
        { id: "t-active", kind: "task", title: "仍在追问跑中", headline: "仍在追问跑中", who: { roleName: "Owner", project: "internal" }, column: "running", reason: "", pending: 0, nodes: [], conclusion: "", lastAt: now - 5_000, links: { sessionId: "t-active" }, seen: false, fresh: false, acts: [] },
        { id: "t-fail-130", kind: "task", title: "退出码 130 的失败会话", headline: "退出码 130 的失败会话", who: { roleName: "Owner", project: "cockpit" }, column: "needs-you", failed: true, reason: "失败", pending: 0, nodes: [{ label: "判断", state: "done" }, { label: "办理", state: "failed" }], conclusion: "", lastAt: now - 10_000, links: { sessionId: "t-fail-130" }, seen: false, fresh: false, acts: ["open", "seen"] },
      ] as any,
    };

    await act(() => render(h(AssistantView, { itemId: "assistant" }), root));
    await act(async () => { await refreshAssistant(); await sleep(30); });

    // 1) 关联任务 t-active 仍在运行：主卡 c-run 不显示归档按钮
    expect(root.querySelector('[data-key="c-run"] [data-act="card-archive"]')).toBeNull();
    // 2) 关联任务 t-fail-130 已失败（failed: true）：主卡 c-fail 允许归档
    const failArchBtn = root.querySelector<HTMLButtonElement>('[data-key="c-fail"] [data-act="card-archive"]')!;
    expect(failArchBtn).not.toBeNull();

    // 3) 服务端拒绝（409）时回滚乐观态，卡片不误移进已归档区
    onPost = (url) => {
      if (url === "/api/assistant/archive") {
        return new Response(JSON.stringify({ ok: false, errorCode: "LINKED_SESSION_ACTIVE", msg: "关联会话正在进行中或有待处理请求，暂不可归档" }), { status: 409 });
      }
    };
    await act(async () => { failArchBtn.click(); await sleep(30); });
    expect(root.querySelector('[data-key="c-fail"] [data-act="card-archive"]')).not.toBeNull();

    // 4) 服务端归档成功并返回 syncedTaskIds：本地 archivedAt 立即标记 t-fail-130 为已归档
    onPost = (url) => {
      if (url === "/api/assistant/archive") {
        CUR = { ...CUR, archivedThreads: { "c-fail": new Date(now + 1000).toISOString() } };
        return new Response(JSON.stringify({ ok: true, threadId: "c-fail", archived: true, syncedTaskIds: ["t-fail-130"], syncedRoomIds: [], msg: "已归档" }), { status: 200 });
      }
    };
    await act(async () => { (root.querySelector('[data-key="c-fail"] [data-act="card-archive"]') as HTMLButtonElement).click(); await sleep(30); });
    expect(roleStore.isArchivedNow("t-fail-130", now - 10_000)).toBeTrue();
  } finally {
    onPost = prevOnPost;
    roleStore.resetArchivedIndexForTests();
    workState.workItems.value = prevWork;
    render(null, root);
    root.remove();
    CUR = ST;
  }
});

test("主动提醒事卡（如 23:00 Git 清理提醒，无 user 首问）：展示追问/接着这件事说入口、续聊带 threadId 归入原卡且单卡专注页可用", async () => {
  const { AssistantView } = await import("./AssistantView.tsx");
  const { refreshAssistant } = await import("./store.ts");
  const prevOnPost = onPost;
  const root = document.createElement("div");
  document.body.appendChild(root);
  const postedBodies: Array<{ url: string; body: any }> = [];
  const gitMsg = {
    id: "git-2300",
    role: "assistant" as const,
    ts: "2026-12-11T15:00:00Z",
    text: "### 🧹 Git 清理提醒：30 个仓库未提交/未推送 · 10 个残留 Worktree\n- `private/ownup`：6 条已合分支\n\n完整交互清单（免登）：https://own.example.com/share/link/abc（如需我派对应角色清理已合分支或 worktree，直接回复即可）",
  };
  try {
    CUR = { messages: [gitMsg] };
    onPost = (url, body) => {
      postedBodies.push({ url, body });
      if (url === "/api/assistant/send") {
        CUR = {
          messages: [
            gitMsg,
            { id: "u-git-1", role: "user", ts: "2026-12-11T15:40:00Z", text: body.text, threadId: body.threadId },
            { id: "a-git-1", role: "assistant", ts: "2026-12-11T15:40:05Z", replyTo: "u-git-1", threadId: body.threadId, text: "已收到，我来派对应角色清理已合分支。" },
          ],
        };
        return new Response(JSON.stringify({ ok: true, id: "u-git-1", msg: "已收到" }), { status: 200 });
      }
    };

    // 1) 主对话卡片墙：紧凑态展示干净标题（无 ### ）与「追问」入口
    await act(() => render(h(AssistantView, { itemId: "assistant" }), root));
    await act(async () => { await refreshAssistant(); await sleep(30); });
    const tile = root.querySelector('[data-key="git-2300"]')!;
    expect(tile).not.toBeNull();
    expect(tile.querySelector(".nx-bento-tile-title")?.textContent).toStartWith("🧹 Git 清理提醒：");
    expect(tile.querySelector('[data-act="continue-thread"]')?.textContent).toBe("追问");

    // 2) 展开后底部同时有「接着这件事说」与「归档」（不再只剩归档）
    await act(async () => { (tile.querySelector('[data-act="expand-card"]') as HTMLButtonElement).click(); await sleep(20); });
    const expanded = root.querySelector('[data-key="git-2300"]')!;
    expect(expanded.getAttribute("data-expanded")).toBe("true");
    const contBtn = expanded.querySelector<HTMLButtonElement>('[data-act="continue-thread"]')!;
    expect(contBtn).not.toBeNull();
    expect(contBtn.textContent).toBe("接着这件事说");
    expect(expanded.querySelector('[data-act="card-archive"]')).not.toBeNull();

    // 3) 点「接着这件事说」展开卡内回复框，发送消息携带 threadId=git-2300，回复归入同一张事卡（2 轮），且首轮折叠标为「主动提醒」
    await act(async () => { contBtn.click(); await sleep(20); });
    const replyBox = root.querySelector('[data-inline-reply="git-2300"]')!;
    expect(replyBox).not.toBeNull();
    const ta = replyBox.querySelector<HTMLTextAreaElement>("textarea")!;
    await act(async () => {
      ta.value = "帮我把已合分支清理一下";
      ta.dispatchEvent(new Event("input", { bubbles: true }));
      await sleep(10);
    });
    const sendBtn = replyBox.querySelector<HTMLButtonElement>(".nx-send, button.primary")!;
    await act(async () => { sendBtn.click(); await sleep(40); });

    const sendCall = postedBodies.find((x) => x.url === "/api/assistant/send");
    expect(sendCall?.body).toMatchObject({ text: "帮我把已合分支清理一下", threadId: "git-2300" });

    const mergedCard = root.querySelector('[data-key="git-2300"]')!;
    expect(mergedCard.querySelector(".nx-as-rounds")?.textContent).toBe("2 轮");
    expect(mergedCard.textContent).toContain("已收到，我来派对应角色清理已合分支。");
    const foldTurn0 = mergedCard.querySelector('[data-turn="git-2300"]')!;
    expect(foldTurn0?.querySelector(".nx-as-turn-tag")?.textContent).toBe("主动提醒");
    expect(foldTurn0?.querySelector(".nx-as-turn-q")?.textContent).toContain("Git 清理提醒");
    expect(foldTurn0?.textContent).not.toContain("较早的一问（已不在最近的记录里）");

    // 4) 单卡专注视图（itemId=as:git-2300）：展示标题、时间与底部常驻输入框，发送同样携带 threadId=git-2300
    await act(() => render(h(AssistantView, { itemId: "as:git-2300" }), root));
    await act(async () => { await sleep(20); });
    expect(root.querySelector("#nx-item-title")?.textContent).toContain("Git 清理提醒");
    expect(root.querySelector(".nx-head-sub")?.textContent).toContain("帮我把已合分支清理一下");
    expect(root.querySelector(".nx-head-time")?.textContent).toContain("起");
    expect(root.querySelector(".nx-as-focus textarea")).not.toBeNull();
  } finally {
    onPost = prevOnPost;
    render(null, root);
    root.remove();
    CUR = ST;
  }
});

test("主动提醒多派发卡片与续聊上浮：折叠态完整露出追问副标题与全部并行派发任务，沉底旧卡续聊发送后自动重排上浮", async () => {
  const { AssistantView } = await import("./AssistantView.tsx");
  const { refreshAssistant } = await import("./store.ts");
  const workState = await import("../state/work.ts");
  const prevWork = workState.workItems.value;
  const prevOnPost = onPost;
  const root = document.createElement("div");
  document.body.appendChild(root);
  try {
    CUR = {
      messages: [
        { id: "u-top", role: "user", text: "最新的一张常规完成卡", ts: "2026-12-13T10:30:00Z" },
        { id: "a-top", role: "assistant", replyTo: "u-top", text: "已处理完成", ts: "2026-12-13T10:31:00Z" },
        { id: "git-multi", role: "assistant", text: "### 🧹 Git 清理提醒：4 个仓库未提交/未推送", ts: "2026-12-12T15:00:00Z" },
      ],
    };
    workState.workItems.value = {
      generatedAt: "2026-12-13T11:05:00Z",
      columns: { "needs-you": 0, running: 0, done: 2 },
      items: [
        { id: "20261213-ui3e", kind: "task", title: "看下四个仓库", headline: "核查本地改动与分支", who: { roleName: "ERP Owner", project: "erp" }, column: "done", reason: "", pending: 0, nodes: [], conclusion: "已过时", lastAt: 1, links: { sessionId: "20261213-ui3e" }, seen: true, fresh: false, acts: [] },
        { id: "20261213-jfws", kind: "task", title: "看下四个仓库", headline: "核查仓库遗留状态", who: { roleName: "ownward Owner", project: "internal" }, column: "done", reason: "", pending: 0, nodes: [], conclusion: "仅未跟踪目录", lastAt: 2, links: { sessionId: "20261213-jfws" }, seen: true, fresh: false, acts: [] },
      ] as any,
    };

    await act(() => render(h(AssistantView, { itemId: "assistant" }), root));
    await act(async () => { await refreshAssistant(); await sleep(30); });

    // 初始顺序：u-top（10:31）在前，git-multi（昨晚 15:00）在后
    const keysBefore = [...root.querySelectorAll(".nx-as-block[data-key]")].map((el) => el.getAttribute("data-key"));
    expect(keysBefore).toEqual(["u-top", "git-multi"]);

    // 对沉在后面的 git-multi 点「追问」并发送消息 -> 触发并行两张派发卡，且发送成功后立即重排上浮到首位
    onPost = (url, body) => {
      if (url === "/api/assistant/send") {
        CUR = {
          messages: [
            ...CUR.messages,
            { id: "u-ask4", role: "user", text: String(body.text || ""), ts: "2026-12-13T10:55:00Z", threadId: "git-multi" },
            { id: "d-1", role: "assistant", replyTo: "u-ask4", threadId: "git-multi", text: "已派发 2 个仓库核查", ts: "2026-12-13T10:56:00Z", dispatch: { taskId: "20261213-ui3e", roleName: "ERP Owner", project: "erp", mode: "new" } },
            { id: "d-2", role: "assistant", replyTo: "u-ask4", threadId: "git-multi", text: "交给 ownward Owner 了", ts: "2026-12-13T10:56:01Z", dispatch: { taskId: "20261213-jfws", roleName: "ownward Owner", project: "internal", mode: "new" } },
          ],
        };
        return new Response(JSON.stringify({ ok: true, id: "u-ask4" }), { status: 200 });
      }
    };

    const contBtn = root.querySelector<HTMLButtonElement>('[data-key="git-multi"] [data-act="continue-thread"]')!;
    await act(async () => { contBtn.click(); await sleep(20); });
    const ta = root.querySelector<HTMLTextAreaElement>('[data-inline-reply="git-multi"] textarea')!;
    await act(async () => {
      ta.value = "看下四个仓库未提交代码都是啥";
      ta.dispatchEvent(new Event("input", { bubbles: true }));
      await sleep(10);
    });
    const sendBtn = root.querySelector<HTMLButtonElement>('[data-inline-reply="git-multi"] .nx-send, [data-inline-reply="git-multi"] button.primary')!;
    await act(async () => { sendBtn.click(); await sleep(40); });

    // refreshWork() 会从测试夹具拉回默认空列表，这里同步注入服务端投影后的 2 张子任务卡以校验 DispatchCard 标题呈现
    await act(async () => {
      workState.workItems.value = {
        generatedAt: "2026-12-13T11:05:00Z",
        columns: { "needs-you": 0, running: 0, done: 2 },
        items: [
          { id: "20261213-ui3e", kind: "task", title: "看下四个仓库", headline: "核查本地改动与分支", who: { roleName: "ERP Owner", project: "erp" }, column: "done", reason: "", pending: 0, nodes: [], conclusion: "已过时", lastAt: 1, links: { sessionId: "20261213-ui3e" }, seen: true, fresh: false, acts: [] },
          { id: "20261213-jfws", kind: "task", title: "看下四个仓库", headline: "核查仓库遗留状态", who: { roleName: "ownward Owner", project: "internal" }, column: "done", reason: "", pending: 0, nodes: [], conclusion: "仅未跟踪目录", lastAt: 2, links: { sessionId: "20261213-jfws" }, seen: true, fresh: false, acts: [] },
        ] as any,
      };
      await sleep(20);
    });

    const keysAfter = [...root.querySelectorAll(".nx-as-block[data-key]")].map((el) => el.getAttribute("data-key"));
    expect(keysAfter[0]).toBe("git-multi");

    // 收起 git-multi 验证折叠态：保留提醒标题、显示「追问：...」副标题、摘要优先实质说明而非「交给 … 了」、两张 DispatchCard 全部可见
    const collapseBtn = root.querySelector<HTMLButtonElement>('[data-key="git-multi"] [data-act="collapse-card"]')!;
    await act(async () => { collapseBtn.click(); await sleep(20); });
    const collapsed = root.querySelector<HTMLElement>('[data-key="git-multi"][data-expanded="false"]')!;
    expect(collapsed).not.toBeNull();
    expect(collapsed.querySelector(".nx-bento-tile-title")?.textContent).toContain("Git 清理提醒");
    expect(collapsed.querySelector(".nx-bento-tile-ask")?.textContent).toContain("看下四个仓库未提交代码都是啥");
    expect(collapsed.querySelector(".nx-bento-tile-sum")?.textContent).toBe("已派发 2 个仓库核查");
    const dispatchCards = [...collapsed.querySelectorAll(".nx-as-card")];
    expect(dispatchCards).toHaveLength(2);
    expect(collapsed.textContent).toContain("核查本地改动与分支");
    expect(collapsed.textContent).toContain("核查仓库遗留状态");
  } finally {
    onPost = prevOnPost;
    workState.workItems.value = prevWork;
    render(null, root);
    root.remove();
    CUR = ST;
  }
});
