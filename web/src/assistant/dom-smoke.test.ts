// 主助手对话冒烟（happy-dom）：消息用 work/ChatView 同一套「22px 方头像 + 正文包裹层」（DESIGN §6），
// 派发卡 / 选角色卡收在包裹层里、在正文下面——不是 .nx-msg 的直接子元素。
// 2026-11-05 生产实撞：W6 C 块把 .nx-msg 改成横向 flex（头像 + 包裹层）后，这里还是 who / 正文 / 派发卡三个平铺，
// 派发卡把正文挤成一列单字。和 work/dom-smoke.test.ts 一样往 globalThis 装整套 DOM，verify.sh 单独一个进程跑。
import { expect, test } from "bun:test";
import type { AssistantState } from "../types.ts";
import { jsonRes, useDomHarness } from "../../test/dom-harness.ts";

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
let onPost: ((url: string, body: any) => Response | Promise<Response> | void) | undefined;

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

// 跟随真实 route 切换草稿和话题，保持 AssistantView 实例，与 NewPane 一致。
async function conversation(item = "assistant") {
  const { AssistantView } = await import("./AssistantView.tsx");
  const { navigate, route } = await import("../router.ts");
  const { refreshAssistant } = await import("./store.ts");
  const root = document.createElement("div"); document.body.appendChild(root);
  navigate({ item });
  const View = () => h(AssistantView, { itemId: route.value.item! });
  posts.length = 0;
  await act(() => render(h(View, {}), root));
  const refresh = () => act(async () => { await refreshAssistant(); await sleep(20); });
  await refresh();
  const input = () => root.querySelector<HTMLTextAreaElement>("textarea.nx-input")!;
  const type = (text: string) => {
    input().value = text;
    input().dispatchEvent(new Event("input", { bubbles: true }));
  };
  const send = async (text?: string) => {
    if (text) type(text);
    await act(async () => { root.querySelector<HTMLButtonElement>(".nx-send")!.click(); await sleep(20); });
  };
  const close = () => {
    render(null, root); root.remove();
    onPost = undefined; CUR = ST;
    navigate({ item: "assistant" });
  };
  return { root, input, type, send, refresh, close, navigate, route };
}

test("新会话直接输入，明确收件人，角色弹窗和重新聚焦均保留草稿；独立咨询不串草稿", async () => {
  const { setDraft } = await import("../work/drafts.ts");
  const { pickerOpen, closePicker } = await import("../new/picker-state.ts");
  const id = "new:consult:selected";
  setDraft(id, "请对比甲乙的进展");
  const { root, input, type, send, navigate, route, close } = await conversation();
  try {
    expect(root.querySelector(".nx-draft textarea")).toBe(input());
    expect(root.querySelector(".nx-as-recipient")?.textContent).toContain("发给");
    expect(root.querySelector(".nx-as-block, .nx-bento-grid")).toBeNull();
    expect(root.textContent).not.toContain("日报编号不对");
    expect(root.querySelector('[data-act="rename-assistant"]')).not.toBeNull();
    expect(root.querySelector('[data-act="assistant-lark-bind"]')).not.toBeNull();
    type("这份草稿还没写完");
    await act(() => root.querySelector<HTMLButtonElement>('[data-act="choose-role"]')!.click());
    expect(pickerOpen.value).toBe(true);
    closePicker();
    input().blur();
    dispatchEvent(new Event("nx-assistant-home"));
    expect(document.activeElement).toBe(input());
    expect(input().value).toBe("这份草稿还没写完");
    await act(() => navigate({ item: id }));
    expect(input().value).toBe("请对比甲乙的进展");
    onPost = () => {
      CUR = { messages: [
        { id: "compare", role: "user", text: "请对比甲乙的进展", ts: ST.messages[0].ts },
        { id: "reply", role: "assistant", replyTo: "compare", text: "甲已提交，乙仍在运行。", ts: ST.messages[1].ts },
      ] };
      return jsonRes({ ok: true, id: "compare" });
    };
    await send();
    expect(posts).toHaveLength(1);
    expect(posts[0].body).toMatchObject({ newThread: true, text: "请对比甲乙的进展" });
    expect(posts[0].body.threadId).toBeUndefined();
    expect(route.value.item).toBe("as:compare");
    await until(() => root.querySelector(".nx-as-focus .nx-msg"));
    expect(root.textContent).toContain("甲已提交，乙仍在运行。");
    await send("/clear");
    expect(route.value.item).toBe("assistant");
    expect(input().value).toBe("这份草稿还没写完");
    await send("/new");
    expect(input().value).toBe("");
    expect(posts).toHaveLength(1);
  } finally { close(); setDraft("assistant", ""); setDraft(id, ""); }
});

test("首句只开一个话题；编排轮结束才自动交接；手动打开旧入口留在原话题，回报仅显示结果入口", async () => {
  const { root, send, refresh, route, navigate, close } = await conversation();
  try {
    onPost = () => {
      CUR = { messages: ST.messages.slice(0, 2), busy: ["u1"] };
      return jsonRes({ ok: true, id: "u1" });
    };
    await send(ST.messages[0].text);
    expect(posts[0].body.newThread).toBeTrue();
    expect(route.value.item).toBe("as:u1");
    await until(() => root.querySelector(".nx-as-card"));
    expect(root.querySelector('.nx-msg .nx-cv-body > .nx-as-card')).not.toBeNull();
    CUR = ST;
    await refresh();
    await until(() => route.value.item === "20261104-ops1");
    expect(route.value.item).toBe("20261104-ops1");
    expect(route.value.drawer).toBeNull();
    await act(() => navigate({ item: "as:u1" }));
    await until(() => root.querySelector(".nx-role-report"));
    expect(route.value.item).toBe("as:u1");
    expect(root.textContent).not.toContain("revision 12");
    expect(root.querySelector(".nx-role-report")?.textContent).toContain("有结论");
    await act(() => root.querySelector<HTMLButtonElement>(".nx-role-report button")!.click());
    expect(route.value.item).toBe("20261104-ops1");
    expect(posts).toHaveLength(1);
  } finally { close(); }
});

test("续聊只发到指定话题；并行派发留在父会话，两个入口各自可达，别的话题的提问和审批不出现", async () => {
  const { root, send, route, close } = await conversation("as:u2");
  try {
    expect(root.querySelector(".nx-cv-body > .nx-as-ask")?.textContent).toContain("ERP Owner");
    onPost = () => {
      CUR = { messages: [...ST.messages,
        { ...ST.messages[0], id: "u3", threadId: "u2", text: "请两个角色分别处理" },
        { ...ST.messages[1], id: "d3", replyTo: "u3" },
        { ...ST.messages[1], id: "d4", replyTo: "u3", dispatch: { taskId: "t4", roleName: "ERP Owner", mode: "new" } },
      ], resolvedAsks: ["a2"], controls: [{ queued: [], active: { messageId: "u1", commandId: "other", sessionId: "s1", waiting: true } }] };
      return jsonRes({ ok: true, id: "u3" });
    };
    await send("请两个角色分别处理");
    expect(posts[0].body.threadId).toBe("u2");
    expect(posts[0].body.newThread).toBeUndefined();
    expect(route.value.item).toBe("as:u2");
    expect(root.querySelector(".nx-dock, [data-kind=active-turn]")).toBeNull();
    await until(() => root.querySelectorAll(".nx-as-card").length === 2);
    expect(root.querySelectorAll(".nx-as-card")).toHaveLength(2);
    expect(root.querySelector(".nx-as-recipient")?.textContent).toContain("综合");
    expect(root.querySelectorAll(".nx-collaboration-summary")).toHaveLength(1);
    expect(root.querySelector(".nx-collaboration")?.textContent).toContain("子任务 · 2");
    await act(() => root.querySelectorAll<HTMLButtonElement>(".nx-as-card")[1].click());
    expect(route.value.item).toBe("t4");
    expect(posts).toHaveLength(1);
  } finally { close(); }
});

test("派发晚到时，新输入、跳转、离开后重进都阻止自动交接，不偷标已读", async () => {
  const { setDraft } = await import("../work/drafts.ts");
  for (const action of ["type", "leave", "revisit"]) {
    const { root, input, type, send, route, navigate, refresh, close } = await conversation();
    try {
      onPost = () => {
        CUR = { messages: ST.messages.slice(0, 1), busy: ["u1"] };
        return jsonRes({ ok: true, id: "u1" });
      };
      await send("帮我查一下");
      expect(route.value.item).toBe("as:u1");
      await until(() => input());
      if (action === "type") type("补充说明");
      else {
        await act(() => navigate({ item: "assistant" }));
        if (action === "revisit") await act(() => navigate({ item: "as:u1" }));
      }
      CUR = ST;
      await refresh();
      expect(route.value.item).toBe(action === "leave" ? "assistant" : "as:u1");
      if (action === "type") expect(input().value).toBe("补充说明");
      expect(posts).toHaveLength(1);
    } finally { close(); setDraft("assistant:u1", ""); }
  }
});

test("首句失败恢复同一草稿，原样重试复用请求 ID；发送中切走不抢当前会话", async () => {
  const { input, send, route, navigate, close } = await conversation();
  try {
    onPost = () => jsonRes({ ok: false, msg: "没有发出" }, 409);
    await send("尝试新会话");
    expect(route.value.item).toBe("assistant");
    expect(input().value).toBe("尝试新会话");
    let resolve!: (result: Response) => void;
    onPost = () => new Promise<Response>((done) => { resolve = done; });
    await send();
    expect(posts[1].body.clientMutationId).toBe(posts[0].body.clientMutationId);
    await act(() => navigate({ item: "as:u2" }));
    await act(async () => { resolve(jsonRes({ ok: true, id: "u1" })); await sleep(20); });
    expect(route.value.item).toBe("as:u2");
    expect(posts).toHaveLength(2);
  } finally { close(); }
});

test("重发孤立消息带原话题和 resendOf，不额外开新话题", async () => {
  CUR = { messages: ST.messages.slice(0, 1), orphans: ["u1"] };
  const { root, close } = await conversation("as:u1");
  try {
    await act(() => root.querySelector<HTMLButtonElement>(".nx-as-orphan button")!.click());
    expect(posts[0].body).toMatchObject({ threadId: "u1", resendOf: "u1" });
    expect(posts[0].body.newThread).toBeUndefined();
  } finally { close(); }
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
  await act(() => render(h(AssistantView, { itemId: "as:q1" }), root));
  await until(() => root.querySelector(".nx-as-cons"));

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

  await act(() => render(h(AssistantView, { itemId: "as:q0" }), root));
  await until(() => root.querySelector('[data-key="q0"] .nx-as-cons'));
  expect(root.querySelector(".nx-as-asking")).toBeNull();
  expect(root.querySelector('[data-key="q0"] .nx-msg[data-role="assistant"] .nx-cv-who .nx-as-simple')?.textContent).toBe("简化模式");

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

  expect(root.textContent).not.toContain("业务运营");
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
  await act(() => render(h(AssistantView, { itemId: "as:u9" }), root));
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
  await act(() => render(h(AssistantView, { itemId: "as:u5" }), root));
  await until(() => root.querySelector(".nx-as-q"));
  const blk = root.querySelector('[data-key="u5"]')!;
  expect(blk.getAttribute("data-state")).toBe("ask");
  expect(root.querySelector(".nx-as-st")?.textContent).toBe("等你回答");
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
  expect(sent[0].body.newThread).toBeUndefined();
  expect(typeof sent[0].body.clientMutationId).toBe("string");
  // 提交成功：键都锁住，等轮询拿到 answer
  expect(submit.disabled).toBe(true);
  expect(opts(0).every((b) => b.disabled)).toBe(true);
  // 服务端投影了 answer：只读，显示当时选的；没有「提交」
  CUR = { messages: [...base.messages.map((m) => m.askUser ? { ...m, askUser: { ...card, answer: { msgId: "u6", ts: "2026-11-04T11:01:00Z", picks: [{ id: "q1", labels: ["三端一起"] }] } } } : m),
    { id: "u6", role: "user", text: "我的选择：…", ts: "2026-11-04T11:01:00Z", answers: { askId: "ask-1", picks: [{ id: "q1", labels: ["三端一起"] }] } }] };
  const { pollAssistant } = await import("./store.ts");
  await act(async () => { await pollAssistant(); await sleep(20); });
  await until(() => root.querySelector(".nx-as-q-h")?.textContent?.includes("已回答"));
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

test("主助手就地操作指定轮次与熔断，恢复后保留输入草稿", async () => {
  const { AssistantView } = await import("./AssistantView.tsx");
  const { refreshAssistant } = await import("./store.ts");
  const root = document.createElement("div"); document.body.appendChild(root);
  CUR = { messages: ST.messages, busy: ["u1"],
    control: { queued: [{ queueId: "queue-a", messageId: "u1" }], stalled: { messageId: "u1", commandId: "old-turn" } },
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
    await act(() => render(h(AssistantView, { itemId: "as:u1" }), root));
    await act(async () => { await refreshAssistant(); });
    expect(root.textContent).toContain("登录认证失效");
    expect(root.querySelector(".nx-as-queue-hint")).toBeNull();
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
    await until(() => !root.querySelector('[data-kind="breaker"]'));
    expect(root.querySelector('[data-kind="breaker"]')).toBeNull();
    expect((root.querySelector(".nx-send") as HTMLButtonElement).disabled).toBe(false);
    expect(input.value).toBe("保留的草稿");
    CUR = { ...CUR, control: { queued: [], active: { messageId: "u1", commandId: "current-turn", sessionId: "org-1", waiting: true } } };
    DECISIONS = [{
      id: "org-1:1", taskId: "org-1", sessionId: "org-1", requestId: "1", runId: "run-1",
      kind: "tool", subject: { toolName: "mcp_agy-fast_fast_batch_search", brief: "mcp_agy-fast_fast_batch_search: Code search" },
      policy: { verdict: "ask", why: "认不出的工具 mcp_agy-fast_fast_batch_search" },
      state: "pending", requestedAt: new Date().toISOString(), rememberLimit: "none",
    }];
    onPost = (url) => {
      if (url === "/api/decisions/org-1%3A1") {
        DECISIONS = [];
        CUR = { ...CUR, control: { queued: [], active: { messageId: "u1", commandId: "current-turn", sessionId: "org-1", waiting: false } } };
        return new Response(JSON.stringify({ ok: true, decision: { id: "org-1:1", state: "decided", outcome: { by: "human", choice: "allow", at: new Date().toISOString() } } }), { status: 200 });
      }
    };
    await act(async () => { await refreshAssistant(); });
    await act(async () => { await sleep(20); });
    expect(root.textContent).toContain("本轮等待你决定");
    const dock = await until(() => root.querySelector(".nx-dock"));
    expect(dock).not.toBeNull();
    expect(dock!.textContent).toContain("mcp_agy-fast_fast_batch_search");
    await act(async () => { (dock!.querySelector('[data-act="allow"]') as HTMLButtonElement).click(); await sleep(20); });
    expect(posts.some((p) => p.url === "/api/decisions/org-1%3A1" && p.body.choice === "allow")).toBe(true);
    await until(() => !root.querySelector(".nx-dock"));
    expect(root.querySelector(".nx-dock")).toBeNull();
    await click("停止本轮");
    expect(posts.at(-1)).toEqual({ url: "/api/assistant/control", body: { action: "stop", target: "current-turn" } });
    expect(button("停止本轮").disabled).toBe(true);
  } finally { render(null, root); root.remove(); onPost = undefined; DECISIONS = []; CUR = ST; }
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

    // 顶栏提供「归档」，点击调 /api/assistant/archive 同步归档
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

test("新卡和专注卡内选模型只随本轮发送，下一份草稿恢复主助手引擎，侧栏独立", async () => {
  const { ActiveEnginePill } = await import("../ActiveEnginePill.tsx");
  const { daemonState } = await import("../state.ts");
  const { AssistantView } = await import("./AssistantView.tsx");
  const { pollAssistant } = await import("./store.ts");
  const previous = daemonState.value;
  const global = { provider: "agy", model: "gemini-4-carbon", effort: "high" };
  daemonState.value = { ...previous, activeEngine: global, assistantEngine: { provider: "codex", model: "gpt-6", effort: "high" } } as typeof previous;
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
        text: "按这个模型执行", ...(threadId ? { threadId } : { newThread: true }), engine: { provider: "claude", model: "sonnet", effort: "low" },
      });
      expect(daemonState.value?.activeEngine).toEqual(global);
      if (!threadId) {
        const trigger = root.querySelector(".nx-etp-trigger")!;
        expect(trigger.querySelector(".nx-start-model")?.textContent).toBe("gpt-6");
        expect(trigger.querySelector(".nx-start-effort")?.textContent).toBe("high");
        expect(trigger.getAttribute("aria-label")).toBe("Codex · gpt-6 · high");
        expect(trigger.getAttribute("data-override")).toBeNull();
        expect(root.querySelector(".nx-sb-engine")?.textContent).toContain("AGY");
      }
    }
    expect(posts.some(p => p.url === "/api/engine/active")).toBe(false);
  } finally { render(null, root); root.remove(); daemonState.value = previous; }
});

test("旧共享会话的审批按原话题排队，Runner 离线或停滞时仍可处理，不显示下一话题或失去来源的审批", async () => {
  const { firstPendingFor } = await import("../state/decisions.ts");
  const pending = (id: string, workItemId: string | null, minute: number, sessionId = "org-shared") => ({
    id, sessionId, workItemId, taskId: "hidden", requestId: id, kind: "tool", state: "pending",
    subject: { toolName: "Read", brief: id }, requestedAt: new Date(60_000 * minute).toISOString(), rememberLimit: "none",
  });
  DECISIONS = [
    pending("unknown", null, 1), pending("other", "as:u2", 2), pending("second", "as:u1", 4, "org-switched"), pending("first", "as:u1", 3),
  ];
  const { root, refresh, navigate, close } = await conversation("as:u1");
  const ids = () => [...root.querySelectorAll(".nx-dock")].map(el => el.getAttribute("data-decision-id"));
  try {
    await until(() => root.querySelector(".nx-dock"));
    expect(ids()).toEqual(["first"]);
    expect(root.querySelector(".nx-as-st")?.getAttribute("data-state")).toBe("ask");
    expect(root.querySelector<HTMLButtonElement>(".nx-send")?.disabled).toBeTrue();
    expect(root.querySelector<HTMLButtonElement>('[data-act="card-archive"]')?.disabled).toBeTrue();
    expect(root.querySelector(".nx-dock")!.textContent).toContain("队列里还有 1 个请求");
    expect(firstPendingFor("org-shared", "as:u1")?.id).toBe("first");
    expect(firstPendingFor("org-shared", "as:u2")?.id).toBe("other");
    expect(firstPendingFor("org-shared", "as:u3")).toBeNull();
    CUR = { ...ST, control: { queued: [], stalled: { messageId: "u1", commandId: "prev" } } };
    await refresh();
    expect(ids()).toEqual(["first"]);
    CUR = { ...ST, control: { queued: [], active: { messageId: "u2", commandId: "next", sessionId: "org-shared", waiting: true } } };
    await act(() => navigate({ item: "as:u2" }));
    await refresh();
    expect(ids()).toEqual(["other"]);
    expect(root.querySelector(".nx-dock")!.textContent).not.toContain("队列里");
    DECISIONS = [pending("unknown", null, 1), pending("first", "as:u1", 3)];
    await act(async () => { await (await import("../state/decisions.ts")).refreshPending(); await sleep(20); });
    expect(ids()).toEqual([]);
    await until(() => root.querySelector('[data-missing-decision="true"]'));
    expect(root.querySelector('[data-missing-decision="true"]')).not.toBeNull();
    expect(posts).toEqual([]);
  } finally { close(); DECISIONS = []; }
});

test("主助手 waiting=true 但暂未拿到 pending Decision 时显示降级提示和刷新按钮，补拉到审批后切回请求坞", async () => {
  const { AssistantView } = await import("./AssistantView.tsx");
  const { refreshAssistant } = await import("./store.ts");
  const root = document.createElement("div"); document.body.appendChild(root);
  try {
    DECISIONS = [];
    CUR = { ...ST, control: { queued: [], active: { messageId: "u2", commandId: "wait-no-dec", sessionId: "org-miss", waiting: true } } };
    await act(() => render(h(AssistantView, { itemId: "as:u2" }), root));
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
    await act(() => render(h(AssistantView, { itemId: "as:sh-err-1" }), root));
    await act(async () => { await refreshAssistant(); });
    await act(async () => { await sleep(30); });

    const errCard = root.querySelector('[data-key="sh-err-1"]')!;
    expect(errCard).not.toBeNull();
    expect(errCard.getAttribute("data-state")).toBe("bad");
    expect(root.querySelector(".nx-as-st")?.textContent).toBe("定时任务执行出错");
    expect(root.querySelector("#nx-item-title")?.textContent).toBe("记忆整理员（工作）");
    expect(errCard.textContent).not.toContain("较早的一问（已不在最近的记录里）");
    const errBox = errCard.querySelector('.nx-alert[data-kind="error"]')!;
    expect(errBox.textContent).toBe("拉取飞书文档超时");
    expect(errBox.textContent).not.toContain("⚠️ 定时异常");
    expect(root.textContent).toContain("打开完整会话 ›");
    expect(root.querySelector('[data-act="card-archive"]')).not.toBeNull();

    await act(() => render(h(AssistantView, { itemId: "as:sh-alert-1" }), root));
    await until(() => root.querySelector('[data-key="sh-alert-1"]'));
    const alertCard = root.querySelector('[data-key="sh-alert-1"]')!;
    expect(alertCard).not.toBeNull();
    expect(alertCard.getAttribute("data-state")).toBe("warn");
    expect(root.querySelector("#nx-item-title")?.textContent).toBe("记忆整理员（工作）｜每日归档与日会周表草稿");
    expect(alertCard.querySelector('.nx-alert[data-kind="error"]')).toBeNull();
    const warnBox = alertCard.querySelector('.nx-alert[data-kind="warning"]')!;
    expect(warnBox).not.toBeNull();
    expect(warnBox.textContent).toContain("飞书授权已过期");
    expect(warnBox.textContent).not.toContain("⚠️ 定时告警");
    expect(warnBox.querySelector("strong")?.textContent).toBe("无法同步议程");
    expect(root.textContent).toContain("打开完整会话 ›");
    expect(root.querySelector('[data-act="card-archive"]')).not.toBeNull();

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
    await act(() => render(h(AssistantView, { itemId: "as:u-file-1" }), root));
    await act(async () => { await refreshAssistant(); });
    await act(async () => { await sleep(30); });
    const card = root.querySelector('[data-key="u-file-1"]')!;
    expect(card).not.toBeNull();
    const chips = [...card.querySelectorAll(".nx-as-files .nx-file-chip")];
    expect(chips).toHaveLength(1);
    expect(chips[0].textContent).toContain("design.pdf");
    expect(chips[0].textContent).toContain("2KB");
  } finally { render(null, root); root.remove(); CUR = ST; }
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

    expect(root.querySelector(".nx-composer .nx-attach")?.getAttribute("title")).toContain("粘贴或拖进来");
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
    await until(() => notice.querySelector(".nx-as-turn-partial"));
    expect(notice.textContent).toContain("正在生成回复…");
    expect(notice.querySelector(".nx-as-turn-partial")?.textContent).toContain("本机与工具链");

    // 暂时没有新正文，工具仍在运行。上一条进度保留在当前话题，追问可独立撤回。
    CUR = {
      messages: [
        ...CUR.messages,
        { id: "extra", role: "user", threadId: "u-live", text: "补充一条", ts: iso(74) },
        { id: "more", role: "user", threadId: "u-live", text: "顺便看看", ts: iso(15) },
        { id: "other", role: "user", text: "另一个话题", ts: iso(10) },
      ],
      control: {
        active: {
          ...CUR.control!.active!,
          partial: undefined,
          lastProgress: "我先看一下最近的工具记录。",
          phase: "thinking",
          runningTools: [{ tool: "clawd_sessions", startedAt: iso(12) }],
        },
        queued: [{ queueId: "q1", messageId: "extra" }, { queueId: "q2", messageId: "more" }, { queueId: "q3", messageId: "other" }],
      },
    };
    await act(async () => { await refreshAssistant(); await sleep(30); });
    await until(() => root.querySelector('[data-kind="queued-turn"]'));
    expect(root.querySelector(".nx-as-focus-block + .nx-as-notices")?.contains(notice)).toBe(true);
    expect(notice.dataset.phase).toBe("tool");
    expect(notice.textContent).toContain("正在调用 clawd_sessions");
    expect(notice.textContent).toContain("工具已运行");
    expect(notice.querySelector(".nx-as-turn-partial")?.textContent).toBe("我先看一下最近的工具记录。");
    expect(root.querySelector(".nx-as-queue-hint")?.textContent).toBe("本轮结束后自动依次处理");
    const queued = root.querySelectorAll('[data-kind="queued-turn"]');
    expect(queued).toHaveLength(2);
    expect(queued[0]?.textContent).toContain("已排队 1 分");
    expect(queued[1]?.textContent).toContain("顺便看看");
    expect(queued[1]?.querySelector("button")?.textContent).toBe("撤回排队消息");
    expect(root.querySelector(".nx-as-st")?.textContent).toBe("本轮正在处理 · 2 条排队中");
    expect((root.querySelector("textarea") as HTMLTextAreaElement).disabled).toBe(false);
  } finally { render(null, root); root.remove(); CUR = ST; }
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

    await act(() => render(h(AssistantView, { itemId: "as:c-run" }), root));
    await act(async () => { await refreshAssistant(); await sleep(30); });

    expect(root.querySelector<HTMLButtonElement>('[data-act="card-archive"]')?.disabled).toBeTrue();
    await act(() => render(h(AssistantView, { itemId: "as:c-fail" }), root));
    await until(() => root.querySelector('[data-key="c-fail"]'));
    // 2) 关联任务 t-fail-130 已失败（failed: true）：主卡 c-fail 允许归档
    const failArchBtn = root.querySelector<HTMLButtonElement>('[data-act="card-archive"]')!;
    expect(failArchBtn).not.toBeNull();

    // 3) 服务端拒绝（409）时回滚乐观态，卡片不误移进已归档区
    onPost = (url) => {
      if (url === "/api/assistant/archive") {
        return new Response(JSON.stringify({ ok: false, errorCode: "LINKED_SESSION_ACTIVE", msg: "关联会话正在进行中或有待处理请求，暂不可归档" }), { status: 409 });
      }
    };
    await act(async () => { failArchBtn.click(); await sleep(30); });
    expect(root.querySelector('[data-act="card-archive"]')).not.toBeNull();

    // 4) 服务端归档成功并返回 syncedTaskIds：本地 archivedAt 立即标记 t-fail-130 为已归档
    onPost = (url) => {
      if (url === "/api/assistant/archive") {
        CUR = { ...CUR, archivedThreads: { "c-fail": new Date(now + 1000).toISOString() } };
        return new Response(JSON.stringify({ ok: true, threadId: "c-fail", archived: true, syncedTaskIds: ["t-fail-130"], syncedRoomIds: [], msg: "已归档" }), { status: 200 });
      }
    };
    await act(async () => { (root.querySelector('[data-act="card-archive"]') as HTMLButtonElement).click(); await sleep(30); });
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

test("无首问的主动提醒也能续聊，保留提醒标题，较早内容折叠后仍能展开", async () => {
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
    await act(() => render(h(AssistantView, { itemId: "as:git-2300" }), root));
    await act(async () => { await refreshAssistant(); await sleep(30); });
    const tile = root.querySelector('[data-key="git-2300"]')!;
    expect(tile).not.toBeNull();
    const replyBox = root.querySelector(".nx-as-focus")!;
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

    await until(() => root.querySelector('[data-turn="git-2300"]'));
    const mergedCard = root.querySelector('[data-key="git-2300"]')!;
    expect(root.querySelector(".nx-head-chips .nx-chip")?.textContent).toBe("2 轮");
    expect(mergedCard.textContent).toContain("已收到，我来派对应角色清理已合分支。");
    const foldTurn0 = mergedCard.querySelector('[data-turn="git-2300"]')!;
    expect(foldTurn0?.querySelector(".nx-as-turn-tag")?.textContent).toBe("主动提醒");
    expect(foldTurn0?.querySelector(".nx-as-turn-q")?.textContent).toContain("Git 清理提醒");
    expect(foldTurn0?.textContent).not.toContain("较早的一问（已不在最近的记录里）");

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

test("引用只附在所选话题，不能单发或触发新建命令，失败重试沿用引用和幂等键", async () => {
  const { root, input, type, send, navigate, route, close } = await conversation("as:u1");
  const hit = (id: string) => act(() => root.querySelector<HTMLButtonElement>(`[data-quote-id="${id}"]`)!.click());
  const preview = () => root.querySelector(".nx-composer .nx-quote");
  const submissions = () => posts.filter(p => p.url === "/api/assistant/send");
  try {
    type("这个判断依据是什么？");
    await hit("u1");
    expect(preview()?.textContent).toContain(ST.messages[0].text);
    expect(input().value).toBe("这个判断依据是什么？");
    await hit("a1");
    expect(root.querySelectorAll(".nx-composer .nx-quote")).toHaveLength(1);
    expect(preview()?.textContent).toContain(ST.messages[1].text);
    await act(() => navigate({ item: "as:u2" }));
    await until(() => input());
    expect(preview()).toBeNull();
    expect(input().value).toBe("");
    await act(() => navigate({ item: "as:u1" }));
    await until(() => input());
    expect(preview()?.textContent).toContain(ST.messages[1].text);
    expect(input().value).toBe("这个判断依据是什么？");
    await act(() => root.querySelector<HTMLButtonElement>('[data-act="cancel-quote"]')!.click());
    expect(preview()).toBeNull();
    expect(input().value).toBe("这个判断依据是什么？");
    await hit("a1");
    await send("  ");
    await send("/new");
    expect(route.value.item).toBe("as:u1");
    expect(submissions()).toHaveLength(0);
    onPost = () => jsonRes({ ok: false, msg: "稍后重试" }, 409);
    await send("这是什么意思？");
    expect(input().value).toBe("这是什么意思？");
    expect(preview()?.textContent).toContain(ST.messages[1].text);
    const first = submissions()[0].body;
    expect(first).toMatchObject({ threadId: "u1", text: "这是什么意思？", quote: { messageId: "a1", role: "assistant", text: ST.messages[1].text } });
    expect(first.newThread).toBeUndefined();
    expect(first.resendOf).toBeUndefined();
    onPost = () => jsonRes({ ok: true });
    await send();
    expect(submissions()[1].body).toEqual(first);
    expect(preview()).toBeNull();
    expect(input().value).toBe("");
  } finally { close(); }
});

test("发送途中离开又返回，迟到的失败恢复同一份文字和引用", async () => {
  const { root, input, send, navigate, close } = await conversation("as:u1");
  const { setDraft } = await import("../work/drafts.ts");
  let finish!: (result: Response) => void;
  try {
    await act(() => root.querySelector<HTMLButtonElement>('[data-quote-id="u1"]')!.click());
    onPost = () => new Promise<Response>(resolve => { finish = resolve; });
    await send("具体哪里？");
    await act(() => navigate({ item: "as:u2" }));
    await until(() => input());
    expect(root.querySelector(".nx-composer .nx-quote")).toBeNull();
    await act(() => navigate({ item: "as:u1" }));
    await until(() => input());
    expect(input().value).toBe("");
    await act(async () => { finish(jsonRes({ ok: false }, 409)); await sleep(20); });
    expect(input().value).toBe("具体哪里？");
    expect(root.querySelector(".nx-composer .nx-quote")?.textContent).toContain(ST.messages[0].text);
    await act(() => root.querySelector<HTMLButtonElement>('[data-act="cancel-quote"]')!.click());
  } finally { close(); setDraft("assistant:u1", ""); }
});

test("选中后即使取消引用也终止旧交接，发送引用后即使单派也不跳转", async () => {
  const { root, send, refresh, route, close } = await conversation();
  const quote = () => act(() => root.querySelector<HTMLButtonElement>('[data-quote-id="a1"]')!.click());
  try {
    onPost = () => {
      CUR = { messages: ST.messages.slice(0, 2), busy: ["u1"] };
      return jsonRes({ ok: true, id: "u1" });
    };
    await send("查一下");
    await until(() => root.querySelector(".nx-as-card"));
    await quote();
    await act(() => root.querySelector<HTMLButtonElement>('[data-act="cancel-quote"]')!.click());
    CUR = ST;
    await refresh();
    expect(route.value.item).toBe("as:u1");
    onPost = (_url, body) => {
      // 即使刷新时还没投影出 quote，发送端也知道本轮带引用。
      CUR = { messages: [...ST.messages,
        { ...ST.messages[0], id: "u3", threadId: "u1", text: body.text },
        { ...ST.messages[1], id: "d3", replyTo: "u3", text: "已转交核对" },
      ] };
      return jsonRes({ ok: true, id: "u3" });
    };
    await quote();
    await send("请确认这项变更");
    await refresh();
    expect(posts.at(-1)?.body.quote.messageId).toBe("a1");
    expect(route.value.item).toBe("as:u1");
    expect(root.textContent).toContain("已转交核对");
  } finally { close(); }
});

test("搜索命中的汇报原文支持引用，正常浏览保留跳入详情入口", async () => {
  const { searchFocus } = await import("../palette/focus.ts");
  const { root, route, send, close } = await conversation("as:u1");
  try {
    expect(root.querySelector(".nx-role-report [data-act=quote-message]")).toBeNull();
    expect(root.querySelector(".nx-role-report button")?.textContent).toContain("查看结果并继续");
    await act(() => {
      searchFocus.value = {
        query: "revision",
        hit: { taskId: "as:u1", messageId: "r1", field: "message", snippet: "revision", project: "", title: "", archived: false, roleName: "", at: 1 },
      };
    });
    const quote = root.querySelector<HTMLButtonElement>('.nx-role-report[data-share-report][data-role=assistant] [data-quote-id="r1"]')!;
    await act(() => quote.click());
    expect(root.querySelector(".nx-composer .nx-quote")?.textContent).toContain(ST.messages[2].text);
    await send("这两个版本的差别是什么？");
    expect(posts.at(-1)?.body).toMatchObject({ threadId: "u1", quote: { messageId: "r1", role: "assistant", text: ST.messages[2].text } });
    expect(route.value.item).toBe("as:u1");
  } finally { close(); searchFocus.value = null; }
});
