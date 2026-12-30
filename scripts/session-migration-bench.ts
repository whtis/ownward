// 会话迁移可行性高风险实测（真实无头 Chrome + CDP + 真实 Ownward Web 构建产物）：
// 1. 长会话（2,400 条消息：600 轮 user/assistant/tool/error/代码块）首屏渲染耗时、DOM 节点数、JS 堆内存与上翻阅读锚点抗 SSE 乱序/突增稳定性；
// 2. CJK 组合输入（isComposing Enter 不误发）、Shift+Enter 换行、Enter 发送与移动端 375×800 视口下 Composer 可见性；
// 3. 跨会话草稿隔离与发送失败迟到回包隔离（切到 B 后 A 的 500 绝不串进 B，回 A 后完整恢复）；
// 4. SSE 断线重连恢复与 401 鉴权失效不吞草稿、不假成功。
// 运行：bun run build:web && bun scripts/session-migration-bench.ts
import assert from "node:assert/strict";
import { join } from "node:path";
import { launchCdp, type Cdp } from "./cdp.ts";

async function until(cdp: Cdp, expression: string, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await cdp.ev(expression)) return;
    await Bun.sleep(50);
  }
  const diag = await cdp.ev(`JSON.stringify({ st: document.querySelector('[data-follow]')?.scrollTop, sh: document.querySelector('[data-follow]')?.scrollHeight, turns: [...document.querySelectorAll('.nx-seg')].slice(0,3).map(e=>e.getAttribute('data-turn')), jump: !!document.querySelector('.nx-jump'), pads: [...document.querySelectorAll('.nx-virt-pad')].map(e=>e.getAttribute('data-pos')), more: document.querySelector('.nx-chat-col .nx-more button')?.textContent })`).catch(() => "");
  throw Error(`timeout: ${expression} diag=${diag} ${cdp.takeErrors()}`);
}

type Msg = {
  id: string;
  role: "user" | "assistant" | "tool" | "system";
  text: string;
  ts: string;
  turn?: number;
  name?: string;
  ok?: boolean;
};

function buildLongHistory(turns: number): Msg[] {
  const out: Msg[] = [];
  const base = Date.parse("2026-12-30T01:00:00Z");
  for (let i = 0; i < turns; i++) {
    const t0 = new Date(base + i * 15_000).toISOString();
    const t1 = new Date(base + i * 15_000 + 2_000).toISOString();
    const t2 = new Date(base + i * 15_000 + 5_000).toISOString();
    const t3 = new Date(base + i * 15_000 + 9_000).toISOString();
    out.push({ id: `u-${i}`, role: "user", text: `第 ${i + 1} 轮测试问题：请核查模块 ${i} 的状态。`, ts: t0 });
    out.push({ id: `t1-${i}`, role: "tool", name: "Read", text: `src/module-${i}.ts`, ok: true, ts: t1 });
    out.push({ id: `t2-${i}`, role: "tool", name: "Bash", text: `bun test module-${i}`, ok: i % 25 !== 0, ts: t2 });
    out.push({
      id: `a-${i}`,
      role: "assistant",
      text: `已完成第 ${i + 1} 轮核查。\n\n\`\`\`ts\nexport const step_${i} = ${i};\n\`\`\`\n关键结论：指标正常。`,
      ts: t3,
    });
  }
  return out;
}

const LONG_TURNS = 600; // 600 * 4 = 2,400 条消息
const longMessages = buildLongHistory(LONG_TURNS);
const shortMessages: Msg[] = [
  { id: "b-u0", role: "user", text: "会话 B 首轮提问", ts: "2026-12-30T03:00:00Z" },
  { id: "b-a0", role: "assistant", text: "会话 B 已有答复", ts: "2026-12-30T03:00:10Z" },
];

let sseConnections = 0;
let sseControllers: ReadableStreamDefaultController<Uint8Array>[] = [];
let sendMode: "ok" | "slow-fail" | "auth-fail" = "ok";
const sentBodies: Array<{ id: string; text: string; clientMutationId?: string }> = [];
const enc = new TextEncoder();

function pushSse(event: string, data: unknown) {
  const frame = enc.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  for (const ctrl of [...sseControllers]) {
    try { ctrl.enqueue(frame); } catch { /* closed */ }
  }
}

const engine = { provider: "codex", model: "gpt-test", effort: "high" };
const itemA = {
  id: "bench-long",
  kind: "task",
  title: "长会话迁移可行性压测（2400 条）",
  headline: "长会话压测",
  who: { roleId: "owner-internal", roleName: "ownward Owner", project: "internal" },
  column: "running",
  reason: "",
  pending: 0,
  nodes: [{ label: "实现", state: "running" }],
  conclusion: "",
  lastAt: Date.parse("2026-12-30T03:50:00Z"),
  startedAt: "2026-12-30T01:00:00Z",
  links: { sessionId: "bench-long" },
  seen: true,
  fresh: false,
  acts: ["open"],
};
const itemB = {
  ...itemA,
  id: "bench-other",
  title: "会话 B 隔离检查",
  headline: "会话 B",
  column: "done",
  nodes: [{ label: "实现", state: "done" }],
  links: { sessionId: "bench-other" },
};

const taskObj = (id: string, title: string, running: boolean) => ({
  id,
  title,
  task: title,
  roleName: "ownward Owner",
  roleId: "owner-internal",
  project: "internal",
  projectDir: "/ws/internal",
  branch: `ownward/${id}`,
  kind: "task",
  status: running ? "running" : "exited",
  exitCode: running ? null : 0,
  startedAt: "2026-12-30T01:00:00Z",
  endedAt: running ? null : "2026-12-30T03:10:00Z",
  pending: 0,
  turn: running ? "running" : "idle",
  final: running ? "" : "会话 B 已有答复",
});

const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  idleTimeout: 120,
  async fetch(req) {
    const url = new URL(req.url);
    const p = url.pathname;
    if (req.method === "POST" && (p === "/api/ui/lang" || p === "/api/presence")) return Response.json({ ok: true });
    if (p === "/api/events") {
      sseConnections++;
      const stream = new ReadableStream<Uint8Array>({
        start(ctrl) {
          sseControllers.push(ctrl);
          ctrl.enqueue(enc.encode(": connected\n\n"));
        },
        cancel() {
          sseControllers = sseControllers.filter((c) => {
            try { return true; } catch { return false; }
          });
        },
      });
      return new Response(stream, { headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" } });
    }
    if (p === "/api/state") {
      return Response.json({
        now: "2026-12-30T04:00:00Z",
        pid: 1,
        queue: 0,
        assistantName: "Ownward",
        hostName: "Bench",
        timezone: "Asia/Shanghai",
        assistantEngine: engine,
        activeEngine: engine,
        dispatchDefaults: engine,
        labs: { rooms: false, draftModelPage: false, sharedInfoPages: false },
      });
    }
    if (p === "/api/work/items") {
      return Response.json({
        items: [itemA, itemB],
        columns: { "needs-you": 0, running: 1, done: 1 },
        generatedAt: "2026-12-30T04:00:00Z",
        version: 1,
        instanceId: "bench",
      });
    }
    if (p === "/api/work/items/bench-long") return Response.json({ ok: true, item: taskObj("bench-long", itemA.title, true), card: itemA });
    if (p === "/api/work/items/bench-other") return Response.json({ ok: true, item: taskObj("bench-other", itemB.title, false), card: itemB });
    if (p === "/api/dev/messages") {
      const id = url.searchParams.get("id");
      const tail = Number(url.searchParams.get("tail") || "0");
      const source = id === "bench-other" ? shortMessages : longMessages;
      const msgs = tail > 0 && source.length > tail ? source.slice(-tail) : source;
      return Response.json({
        id,
        providerId: "codex",
        backend: "codex",
        model: "gpt-test",
        effort: "high",
        turn: id === "bench-long" ? "running" : "idle",
        control: "ownward",
        operability: "active",
        canInput: true,
        ctxTokens: 48_000,
        ctxWindow: 1_000_000,
        approvalMode: "ask",
        omitted: Math.max(0, source.length - msgs.length),
        messages: msgs,
        pending: [],
        queued: [],
      });
    }
    if (p === "/api/dev/send" && req.method === "POST") {
      const body = await req.json() as { id: string; text: string; clientMutationId?: string };
      if (sendMode === "slow-fail") {
        await Bun.sleep(450);
        return Response.json({ ok: false, msg: "模拟发送失败（测试迟到回包隔离）" }, { status: 500 });
      }
      if (sendMode === "auth-fail") {
        return Response.json({ ok: false, msg: "未认证，请重新登录" }, { status: 401 });
      }
      sentBodies.push(body);
      return Response.json({ ok: true, queued: false });
    }
    if (p === "/api/providers/catalog") {
      return Response.json({
        enabled: { codex: true, claude: false, agy: false, codebuddy: false, pi: false },
        codex: {
          label: "Codex",
          source: "cli-models",
          defaultModel: "gpt-test",
          defaultEffort: "high",
          models: [{ slug: "gpt-test", displayName: "GPT Test", efforts: ["low", "high"], defaultEffort: "high", fast: null }],
        },
      });
    }
    if (p === "/api/dev/recent") return Response.json([]);
    if (p === "/api/decisions") return Response.json({ items: [] });
    if (p.startsWith("/api/")) return Response.json({ ok: true, items: [], sessions: [], roles: [], decisions: [] });
    if (p === "/" || /^\/[\w.-]+\.(js|css|png|ico|svg|webmanifest)$/.test(p)) {
      for (const dir of ["dist", "public"]) {
        const asset = Bun.file(join(import.meta.dir, "../web", dir, p === "/" ? "index.html" : p));
        if (await asset.exists()) return new Response(asset);
      }
    }
    return new Response(null, { status: 404 });
  },
});

const cdp = await launchCdp({ lang: "zh-CN" });

try {
  await cdp.send("Performance.enable");
  const metrics = async () => {
    const res = await cdp.send("Performance.getMetrics") as { metrics: Array<{ name: string; value: number }> };
    return Object.fromEntries(res.metrics.map((m) => [m.name, m.value]));
  };

  // === 1. 长会话（2,400 条消息 = 600 轮）在 375×800 手机视口下压测 ===
  const t0 = performance.now();
  await cdp.open(server.url.origin + "/?tab=work&item=bench-long", { width: 375, height: 800, waitMs: 300 });
  await until(cdp, "document.querySelectorAll('.nx-msg').length >= 100");
  const renderMs = Math.round(performance.now() - t0);
  const perf1 = await metrics();
  const longStats = await cdp.ev<{
    msgNodes: number;
    totalNodes: number;
    scrollHeight: number;
    clientHeight: number;
    scrollTop: number;
    composerVisible: boolean;
  }>(`(() => {
    const scroller = document.querySelector('[data-follow]');
    const ta = document.querySelector('.nx-composer textarea');
    const r = ta?.getBoundingClientRect();
    return {
      msgNodes: document.querySelectorAll('.nx-msg').length,
      totalNodes: document.querySelectorAll('*').length,
      scrollHeight: scroller?.scrollHeight ?? 0,
      clientHeight: scroller?.clientHeight ?? 0,
      scrollTop: scroller?.scrollTop ?? 0,
      composerVisible: !!r && r.height > 0 && r.bottom <= innerHeight + 1 && r.top >= 0,
    };
  })()`);
  assert(longStats.composerVisible, "composer not visible on 375x800 long session");

  // 滚动性能 + 阅读锚点稳定性（上翻阅读期间涌入 20 条乱序/重复 SSE 更新）
  const anchorBefore = await cdp.ev<number>(`(() => {
    const el = document.querySelector('[data-follow]');
    el.scrollTop = Math.max(0, Math.round(el.scrollHeight * 0.45));
    el.dispatchEvent(new Event('scroll'));
    return el.scrollTop;
  })()`);
  await until(cdp, "!!document.querySelector('.nx-jump')");

  // 连续追加 20 条消息并推乱序/重复 SSE 事件
  for (let k = 0; k < 20; k++) {
    longMessages.push({
      id: `stream-${k}`,
      role: "assistant",
      text: `流式增量补推 #${k}`,
      ts: new Date(Date.parse("2026-12-30T04:01:00Z") + k * 1000).toISOString(),
    });
    // 故意推乱序版本号 + 重复帧
    pushSse("work", { version: k % 2 === 0 ? 100 + k : 99, items: [itemA, itemB] });
    pushSse("dev", { id: "bench-long", turn: "running" });
  }
  await Bun.sleep(400);
  const anchorAfter = await cdp.ev<{ scrollTop: number; jumpVisible: boolean }>(`(() => {
    const el = document.querySelector('[data-follow]');
    return { scrollTop: el.scrollTop, jumpVisible: !!document.querySelector('.nx-jump') };
  })()`);
  assert(Math.abs(anchorAfter.scrollTop - anchorBefore) <= 4,
    `reading anchor drifted: before=${anchorBefore} after=${anchorAfter.scrollTop}`);
  assert(anchorAfter.jumpVisible, "JumpLatest button disappeared while scrolled up");

  // 点「↓ 最新」回到最底
  await cdp.ev("document.querySelector('.nx-jump').click()");
  await until(cdp, "!document.querySelector('.nx-jump')");
  const perf2 = await metrics();

  // === 1b. 展开全量 2,400+ 条消息（点击「显示更早的 N 段」/「载入更早的消息」至全量），实测段落级窗口虚拟化 DOM 上限与帧耗时 ===
  let expandClicks = 0;
  let prependAnchorPreserved = true;
  let maxPrependDriftPx = 0;
  const expandStart = performance.now();
  while (expandClicks < 16) {
    const label = await cdp.ev<string | null>("document.querySelector('.nx-chat-col .nx-more button')?.textContent ?? null");
    if (!label) break;
    // 记录展开前顶部可见段落的 turn 与相对视口偏移（等待 1 帧让虚拟窗口回到顶部首段），验证 prepend 锚点补偿
    const beforeSeg = await cdp.ev<{ turn: string | null; top: number } | null>(`(async () => {
      const el = document.querySelector('[data-follow]');
      el.scrollTop = 0;
      el.dispatchEvent(new Event('scroll'));
      await new Promise((r) => requestAnimationFrame(r));
      const seg = document.querySelector('.nx-chat-col .nx-seg[data-turn]');
      if (!seg) return null;
      return { turn: seg.getAttribute('data-turn'), top: Math.round(seg.getBoundingClientRect().top - el.getBoundingClientRect().top) };
    })()`);
    await cdp.ev("document.querySelector('.nx-chat-col .nx-more button').click()");
    expandClicks++;
    await Bun.sleep(250);
    if (beforeSeg?.turn) {
      const afterTop = await cdp.ev<number | null>(`(() => {
        const el = document.querySelector('[data-follow]');
        const seg = document.querySelector('.nx-chat-col .nx-seg[data-turn="${beforeSeg.turn}"]');
        return seg ? Math.round(seg.getBoundingClientRect().top - el.getBoundingClientRect().top) : null;
      })()`);
      if (afterTop === null) {
        prependAnchorPreserved = false;
      } else {
        const drift = Math.abs(afterTop - beforeSeg.top);
        if (drift > maxPrependDriftPx) maxPrependDriftPx = drift;
        if (drift > 40) prependAnchorPreserved = false;
      }
    }
  }
  const fullExpandMs = Math.round(performance.now() - expandStart);
  const perfBeforeScroll = await metrics();
  const expandedStats = await cdp.ev<{
    msgNodes: number;
    totalNodes: number;
    maxTotalNodes: number;
    maxSegNodes: number;
    scrollHeight: number;
    jumpMaxFrameMs: number;
    jumpAvgFrameMs: number;
    contMaxFrameMs: number;
    contAvgFrameMs: number;
  }>(`(async () => {
    const el = document.querySelector('[data-follow]');
    const maxScroll = Math.max(1, el.scrollHeight - el.clientHeight);
    const jumpFrames = [];
    let maxTotalNodes = 0;
    let maxSegNodes = 0;
    // 20 步跨全行程大跨度跳滚（每步跨 ~8,300px，触发整窗替换 + Preact 提交 + 同步 Style/Layout 重排）
    for (let i = 0; i < 20; i++) {
      const t0 = performance.now();
      el.scrollTop = Math.round((maxScroll * i) / 19);
      el.dispatchEvent(new Event('scroll'));
      await Promise.resolve();
      await Promise.resolve();
      void el.scrollHeight;
      void el.getBoundingClientRect();
      jumpFrames.push(performance.now() - t0);
      const total = document.querySelectorAll('*').length;
      const segs = document.querySelectorAll('.nx-seg').length;
      if (total > maxTotalNodes) maxTotalNodes = total;
      if (segs > maxSegNodes) maxSegNodes = segs;
      await new Promise((r) => setTimeout(r, 0));
    }
    // 30 步连续快速滑动（每帧 480px 模拟手指快速惯性滑屏，检验滞回滑窗下每帧主线程提交+布局耗时）
    const contFrames = [];
    let pos = Math.max(0, maxScroll - 480 * 30);
    el.scrollTop = pos;
    el.dispatchEvent(new Event('scroll'));
    await Promise.resolve();
    void el.scrollHeight;
    for (let i = 0; i < 30; i++) {
      pos = Math.min(maxScroll, pos + 480);
      const t0 = performance.now();
      el.scrollTop = pos;
      el.dispatchEvent(new Event('scroll'));
      await Promise.resolve();
      await Promise.resolve();
      void el.scrollHeight;
      void el.getBoundingClientRect();
      contFrames.push(performance.now() - t0);
      const total = document.querySelectorAll('*').length;
      const segs = document.querySelectorAll('.nx-seg').length;
      if (total > maxTotalNodes) maxTotalNodes = total;
      if (segs > maxSegNodes) maxSegNodes = segs;
    }
    const round1 = (n) => Math.round(n * 10) / 10;
    const avg = (arr) => round1(arr.reduce((a, b) => a + b, 0) / arr.length);
    return {
      msgNodes: document.querySelectorAll('.nx-msg').length,
      totalNodes: document.querySelectorAll('*').length,
      maxTotalNodes,
      maxSegNodes,
      scrollHeight: el.scrollHeight,
      jumpMaxFrameMs: round1(Math.max(...jumpFrames)),
      jumpAvgFrameMs: avg(jumpFrames),
      contMaxFrameMs: round1(Math.max(...contFrames)),
      contAvgFrameMs: avg(contFrames),
    };
  })()`);
  const perfExpanded = await metrics();
  const cdpScrollTaskAvgMs = Number((((perfExpanded.TaskDuration - perfBeforeScroll.TaskDuration) * 1000) / 50).toFixed(2));
  const cdpScrollLayoutAvgMs = Number(((((perfExpanded.LayoutDuration - perfBeforeScroll.LayoutDuration) + (perfExpanded.RecalcStyleDuration - perfBeforeScroll.RecalcStyleDuration)) * 1000) / 50).toFixed(2));
  assert(prependAnchorPreserved && maxPrependDriftPx <= 4,
    `prepend anchor drifted: preserved=${prependAnchorPreserved} maxDrift=${maxPrependDriftPx}px`);
  assert(expandedStats.totalNodes < 2500 && expandedStats.maxTotalNodes < 2500,
    `virtualization DOM budget exceeded: end=${expandedStats.totalNodes} peak=${expandedStats.maxTotalNodes}`);
  assert(expandedStats.jumpAvgFrameMs < 16.6 && expandedStats.contAvgFrameMs < 16.6,
    `full-expanded scroll frame work too slow: jumpAvg=${expandedStats.jumpAvgFrameMs}ms contAvg=${expandedStats.contAvgFrameMs}ms`);

  // 全量 600 轮展开后首尾滚动定位与 JumpLatest 回底核验
  await cdp.ev(`(async () => {
    const el = document.querySelector('[data-follow]');
    el.scrollTop = 0;
    el.dispatchEvent(new Event('scroll'));
    await new Promise((r) => requestAnimationFrame(r));
  })()`);
  await until(cdp, "!!document.querySelector('.nx-seg[data-turn=\"0\"]') && !!document.querySelector('.nx-jump')");
  await cdp.ev("document.querySelector('.nx-jump').click()");
  await until(cdp, "!document.querySelector('.nx-jump') && document.body.innerText.includes('第 600 轮测试问题') && !!document.querySelector('.nx-seg[data-turn=\"2396\"] .nx-live') && !document.querySelector('.nx-virt-pad[data-pos=\"bottom\"]')");

  // === 2. CJK 组合输入（isComposing）+ Shift+Enter 换行 + Enter 发送 ===
  const sendCountBefore = sentBodies.length;
  await cdp.ev(`(() => {
    const ta = document.querySelector('.nx-composer textarea');
    ta.focus();
    ta.value = '你好';
    ta.dispatchEvent(new Event('input', { bubbles: true }));
    ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true, cancelable: true }));
    ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', shiftKey: true, bubbles: true, cancelable: true }));
  })()`);
  await Bun.sleep(150);
  assert.equal(sentBodies.length, sendCountBefore, "isComposing or Shift+Enter prematurely sent message");

  await cdp.ev(`(() => {
    const ta = document.querySelector('.nx-composer textarea');
    ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
  })()`);
  await until(cdp, `document.querySelector('.nx-composer textarea')?.value === ''`);
  await Bun.sleep(100);
  assert.equal(sentBodies.length, sendCountBefore + 1, "Enter should send exactly once");
  assert.equal(sentBodies.at(-1)?.text, "你好");
  assert(Boolean(sentBodies.at(-1)?.clientMutationId), "missing clientMutationId");

  // === 3. 跨会话草稿隔离 + 慢失败迟到回包隔离（A 发送中切到 B，A 500 绝不串进 B） ===
  sendMode = "slow-fail";
  await cdp.ev(`(() => {
    const ta = document.querySelector('.nx-composer textarea');
    ta.focus();
    ta.value = 'ONLY-FOR-SESSION-A';
    ta.dispatchEvent(new Event('input', { bubbles: true }));
    ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
  })()`);
  await Bun.sleep(100); // A 正在发送中（450ms 后 500）
  // 立即切到会话 B 并输入 B 的草稿
  await cdp.ev("history.pushState({}, '', '/?tab=work&item=bench-other'); dispatchEvent(new PopStateEvent('popstate'))");
  await until(cdp, "document.body.innerText.includes('会话 B 已有答复')");
  await cdp.ev(`(() => {
    const ta = document.querySelector('.nx-composer textarea');
    ta.focus();
    ta.value = 'DRAFT-FOR-SESSION-B';
    ta.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  // 等 A 的 500 迟到回包抵达
  await Bun.sleep(600);
  const bDraftAfterLateFailure = await cdp.ev<string>("document.querySelector('.nx-composer textarea')?.value");
  assert.equal(bDraftAfterLateFailure, "DRAFT-FOR-SESSION-B", "Session A late failure leaked into Session B!");
  // 切回 A：A 失败的原话必须恢复在 A 的草稿里
  await cdp.ev("history.pushState({}, '', '/?tab=work&item=bench-long'); dispatchEvent(new PopStateEvent('popstate'))");
  await until(cdp, "document.querySelector('.nx-composer textarea')?.value === 'ONLY-FOR-SESSION-A'");

  // === 4. 401 凭据撤销时不吞草稿且不假成功；SSE 断线后自动重连 ===
  sendMode = "auth-fail";
  await cdp.ev(`(() => {
    const ta = document.querySelector('.nx-composer textarea');
    ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
  })()`);
  await Bun.sleep(250);
  const draftAfter401 = await cdp.ev<string>("document.querySelector('.nx-composer textarea')?.value");
  assert.equal(draftAfter401, "ONLY-FOR-SESSION-A", "401 failure must restore draft instead of swallowing it");

  // 主动切断所有 SSE 连接，验证 EventSource 自动重连
  const sseBeforeDrop = sseConnections;
  for (const ctrl of sseControllers) {
    try { ctrl.close(); } catch { /* ignore */ }
  }
  sseControllers = [];
  const sseDeadline = Date.now() + 8_000;
  while (sseConnections <= sseBeforeDrop && Date.now() < sseDeadline) await Bun.sleep(100);
  assert(sseConnections > sseBeforeDrop, "SSE did not reconnect after server drop");

  assert.deepEqual(cdp.takeExceptions(), []);

  const report = {
    viewport: "375x800",
    totalMessagesFixture: longMessages.length,
    initialTail: {
      renderedMsgNodes: longStats.msgNodes,
      totalDomNodes: longStats.totalNodes,
      initialRenderMs: renderMs,
      jsHeapUsedMB: Number(((perf1.JSHeapUsedSize || 0) / (1024 * 1024)).toFixed(2)),
      jsHeapAfterSseMB: Number(((perf2.JSHeapUsedSize || 0) / (1024 * 1024)).toFixed(2)),
      scrollHeightPx: longStats.scrollHeight,
      anchorDriftPx: Math.abs(anchorAfter.scrollTop - anchorBefore),
    },
    fullExpanded: {
      expandClicks,
      fullExpandMs,
      renderedMsgNodes: expandedStats.msgNodes,
      totalDomNodes: expandedStats.totalNodes,
      peakDomNodesAcrossScroll: expandedStats.maxTotalNodes,
      peakSegNodesAcrossScroll: expandedStats.maxSegNodes,
      scrollHeightPx: expandedStats.scrollHeight,
      jsHeapUsedMB: Number(((perfExpanded.JSHeapUsedSize || 0) / (1024 * 1024)).toFixed(2)),
      prependAnchorPreserved,
      maxPrependDriftPx,
      scrollMaxFrameMs: expandedStats.jumpMaxFrameMs,
      scrollAvgFrameMs: expandedStats.jumpAvgFrameMs,
      continuousScrollMaxFrameMs: expandedStats.contMaxFrameMs,
      continuousScrollAvgFrameMs: expandedStats.contAvgFrameMs,
      cdpScrollTaskAvgMs,
      cdpScrollLayoutAvgMs,
    },
    imeComposingSafe: true,
    crossSessionLateFailureIsolated: true,
    auth401DraftPreserved: true,
    sseReconnected: sseConnections > sseBeforeDrop,
    sseConnections,
  };
  console.log("SESSION_MIGRATION_BENCH:", JSON.stringify(report, null, 2));
} finally {
  server.stop(true);
  await cdp.close();
}
