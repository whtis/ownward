// 会话内交付 / 拍板回执卡 DOM 冒烟（happy-dom）：
// 覆盖全部状态（运行中 / 等待 Runner 空闲升级生产 / 已上线生产 / 仅预发布 / 已开 PR / 失败 / 暂不发布 / 搁置带理由 /
// 非交付拍板）、历史会话 /compact 后不丢且过程入口排在尾随回执卡之前、以及 hasActiveDeliveryReceipt 轮询判定。
import { afterAll, beforeAll, expect, test } from "bun:test";
import { Window } from "happy-dom";

const win = new Window({ url: "http://127.0.0.1:4517/?tab=work&item=20261207-wt4n&view=chat" });
const g = globalThis as any;
const KEYS = [
  "window", "document", "navigator", "location", "history", "localStorage", "sessionStorage",
  "HTMLElement", "HTMLTextAreaElement", "HTMLInputElement", "HTMLSelectElement", "HTMLDialogElement",
  "Element", "Node", "Text", "Event", "KeyboardEvent", "MouseEvent", "CustomEvent",
  "matchMedia", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame",
  "addEventListener", "removeEventListener", "dispatchEvent", "DocumentFragment", "SVGElement",
];
const saved: Record<string, unknown> = {};
let h: any, render: any, act: any;

beforeAll(async () => {
  for (const k of KEYS) {
    saved[k] = g[k];
    const v = (win as any)[k];
    g[k] = typeof v === "function" && /^[a-z]/.test(k) ? v.bind(win) : v;
  }
  ({ h, render } = await import("preact"));
  ({ act } = await import("preact/test-utils"));
  (await import("../time.ts")).configureTime({ timeZone: "Asia/Shanghai", locale: "zh-CN" });
});

afterAll(() => {
  for (const k of Object.keys(saved)) g[k] = saved[k];
  win.close();
});

async function mountChat(messages: any[]) {
  const { ChatView } = await import("./ChatView.tsx");
  const { conversationModel } = await import("../conversation/view-model.ts");
  const dev: any = { messages, turn: "idle", control: "ownward", backend: "agy", pending: [], queued: [] };
  const model = conversationModel({ messages, turn: "idle", pendingCount: 0 });
  const root = document.createElement("div");
  document.body.appendChild(root);
  await act(() => render(h(ChatView, {
    model,
    dev,
    agent: "ownward Owner",
    sessionId: "20261207-wt4n",
    activeTurn: null,
    error: "",
  }), root));
  return {
    root,
    done: () => { render(null, root); root.remove(); },
  };
}

test("历史会话含自动压缩分隔线与已上线回执：过程入口排在尾随回执卡之前，压缩提示与回执均不拉长轮次用时", async () => {
  const msgs = [
    { role: "user", text: "优化配置审阅及全站弹窗", ts: "2026-12-07T06:30:00.000Z" },
    { role: "tool", name: "Edit", text: "web/src/dialog.tsx", ts: "2026-12-07T06:35:00.000Z" },
    { role: "assistant", text: "请在请求坞中点选交付动作（预发布并上线 / 仅放预发布 / 提交并开 PR）。", ts: "2026-12-07T06:36:00.000Z" },
    { role: "system", name: "compact", text: "系统已自动压缩上下文", ts: "2026-12-07T08:42:00.000Z" },
    {
      role: "system",
      name: "delivery-receipt",
      text: "已上线生产 · 预发布并上线",
      ts: "2026-12-07T08:55:16.360Z",
      receipt: {
        id: "dlv-mxd1brt4-c3aa1d",
        kind: "delivery",
        taskId: "20261207-wt4n",
        title: "可交付放行：优化配置审阅及全站弹窗",
        choiceLabel: "预发布并上线",
        actedAt: "2026-12-07T08:55:16.360Z",
        endedAt: "2026-12-07T09:02:07.000Z",
        via: "web",
        action: "stage-ship",
        status: "shipped",
        branch: "ownward/20261207-wt4n",
        targetBranch: "master",
        commitSha: "7eda0fa3",
        pushed: true,
        deployed: true,
      },
    },
  ];
  const m = await mountChat(msgs);
  const segs = m.root.querySelectorAll(".nx-seg");
  expect(segs.length).toBe(1);

  // 自动压缩分隔线在主区轻量展示，过程入口排在尾随交付回执卡之前，且用时仍是 6 分钟而非 2 小时+
  const seg1 = segs[0]!;
  expect(seg1.querySelector('.nx-divider[data-kind="compact"]')?.textContent).toBe("系统已自动压缩上下文");
  const children = [...seg1.children];
  const procIdx = children.findIndex((el) => el.classList.contains("nx-proc-entry"));
  const receiptIdx = children.findIndex((el) => el.classList.contains("nx-receipt"));
  expect(procIdx).toBeGreaterThan(-1);
  expect(receiptIdx).toBeGreaterThan(procIdx);
  expect(seg1.querySelector(".nx-proc-sum")?.textContent).toContain("6 分钟");
  expect(seg1.querySelector(".nx-proc-sum")?.textContent).not.toContain("小时");

  const card = m.root.querySelector(".nx-receipt")!;
  expect(card.getAttribute("data-status")).toBe("shipped");
  expect(card.getAttribute("data-tone")).toBe("ok");
  expect(card.textContent).toContain("已上线生产");
  expect(card.textContent).toContain("点选「预发布并上线」");
  expect(card.textContent).toContain("ownward/20261207-wt4n → master");
  expect(card.textContent).toContain("7eda0fa3");
  expect(card.textContent).toContain("已推送 origin/master");
  expect(card.textContent).toContain("生产服务已升级");
  expect(card.textContent).toContain("Web · 12-07 16:55 → 17:02");
  m.done();
});

test("交付回执覆盖全部状态：进行中、等待空闲升级、仅预发布、已开 PR、失败、暂不发布与搁置带理由", async () => {
  const { hasActiveDeliveryReceipt } = await import("../state/session.ts");
  const baseTs = "2026-12-08T03:00:00.000Z";
  const receipts = [
    {
      id: "r-run",
      kind: "delivery",
      taskId: "t1",
      title: "交付放行",
      choiceLabel: "预发布并上线",
      actedAt: "2026-12-08T03:01:00.000Z",
      via: "web",
      action: "stage-ship",
      status: "running",
      phase: "2/6 验证门（verify.sh）",
      branch: "ownward/t1",
    },
    {
      id: "r-wait",
      kind: "delivery",
      taskId: "t1",
      title: "交付放行",
      choiceLabel: "预发布并上线",
      actedAt: "2026-12-08T03:02:00.000Z",
      via: "web",
      action: "stage-ship",
      status: "waiting_idle",
      phase: "等待生产 Runner 空闲升级生产（当前 2 个轮次在跑）",
      branch: "ownward/t1",
      targetBranch: "master",
      commitSha: "11223344",
      pushed: true,
    },
    {
      id: "r-stage",
      kind: "delivery",
      taskId: "t1",
      title: "交付放行",
      choiceLabel: "仅放预发布",
      actedAt: "2026-12-08T03:03:00.000Z",
      endedAt: "2026-12-08T03:05:00.000Z",
      via: "web",
      action: "stage",
      status: "staged",
      branch: "ownward/t1",
      targetBranch: "dev",
      commitSha: "22334455",
      previewUrl: "http://127.0.0.1:4519",
      deployed: false,
    },
    {
      id: "r-pr",
      kind: "delivery",
      taskId: "t1",
      title: "交付放行",
      choiceLabel: "提交并开 PR",
      actedAt: "2026-12-08T03:06:00.000Z",
      endedAt: "2026-12-08T03:06:08.000Z",
      via: "mobile",
      action: "pr",
      status: "pr_opened",
      branch: "ownward/t1",
      pushed: true,
      prUrl: "https://github.com/org/repo/pull/241",
    },
    {
      id: "r-fail",
      kind: "delivery",
      taskId: "t1",
      title: "交付放行",
      choiceLabel: "预发布并上线",
      actedAt: "2026-12-08T03:07:00.000Z",
      endedAt: "2026-12-08T03:08:00.000Z",
      via: "web",
      action: "stage-ship",
      status: "failed",
      branch: "ownward/t1",
      targetBranch: "master",
      commitSha: "aabbccdd",
      pushed: true,
      deployed: false,
      failureStage: "2/3 等生产 Runner 空闲",
      errorSummary: "生产 Runner 15 分钟仍未空闲：代码已合入并 push",
    },
    {
      id: "r-skip",
      kind: "delivery",
      taskId: "t1",
      title: "交付放行",
      choiceLabel: "暂不发布",
      actedAt: "2026-12-08T03:09:00.000Z",
      via: "lark",
      action: "skip",
      status: "skipped",
      branch: "ownward/t1",
    },
    {
      id: "r-shelve",
      kind: "delivery",
      taskId: "t1",
      title: "交付放行",
      choiceLabel: "暂不交付",
      actedAt: "2026-12-08T03:10:00.000Z",
      via: "web",
      action: "skip",
      status: "shelved",
      branch: "ownward/t1",
      reason: "先补一条暗色模式验收",
    },
  ];
  const msgs = [
    { role: "user", text: "做完告诉我", ts: baseTs },
    { role: "assistant", text: "已就绪", ts: "2026-12-08T03:00:30.000Z" },
    ...receipts.map((r) => ({ role: "system", name: "delivery-receipt", text: r.choiceLabel, ts: r.actedAt, receipt: r })),
  ];

  expect(hasActiveDeliveryReceipt({ messages: msgs, turn: "idle" } as any)).toBe(true);
  expect(hasActiveDeliveryReceipt({ messages: msgs.slice(0, 2), turn: "idle" } as any)).toBe(false);

  const m = await mountChat(msgs);
  const cards = [...m.root.querySelectorAll(".nx-receipt")];
  expect(cards.length).toBe(7);

  // running
  expect(cards[0]!.getAttribute("data-status")).toBe("running");
  expect(cards[0]!.querySelector('.nx-receipt-dot[data-pulse="true"]')).not.toBeNull();
  expect(cards[0]!.textContent).toContain("交付执行中");
  expect(cards[0]!.textContent).toContain("2/6 验证门（verify.sh）");

  // waiting_idle
  expect(cards[1]!.getAttribute("data-status")).toBe("waiting_idle");
  expect(cards[1]!.textContent).toContain("等待 Runner 空闲升级生产");
  expect(cards[1]!.textContent).toContain("11223344");

  // staged (preview only)
  expect(cards[2]!.getAttribute("data-status")).toBe("staged");
  expect(cards[2]!.textContent).toContain("已放预发布");
  expect(cards[2]!.textContent).toContain("未合入主干（仅预发布）");
  const previewLink = cards[2]!.querySelector("a.nx-receipt-link") as HTMLAnchorElement | null;
  expect(previewLink?.getAttribute("href")).toBe("http://127.0.0.1:4519");

  // pr_opened
  expect(cards[3]!.getAttribute("data-status")).toBe("pr_opened");
  const prLink = cards[3]!.querySelector("a.nx-receipt-link") as HTMLAnchorElement | null;
  expect(prLink?.getAttribute("href")).toBe("https://github.com/org/repo/pull/241");
  expect(prLink?.textContent).toContain("PR #241");
  expect(cards[3]!.textContent).toContain("手机");

  // failed
  expect(cards[4]!.getAttribute("data-status")).toBe("failed");
  expect(cards[4]!.getAttribute("data-tone")).toBe("bad");
  expect(cards[4]!.textContent).toContain("失败阶段：2/3 等生产 Runner 空闲");
  expect(cards[4]!.textContent).toContain("尚未升级生产");
  expect(cards[4]!.querySelector('[role="alert"]')?.textContent).toContain("代码已合入并 push");

  // skipped
  expect(cards[5]!.getAttribute("data-status")).toBe("skipped");
  expect(cards[5]!.textContent).toContain("已暂不发布");
  expect(cards[5]!.textContent).toContain("分支与工作区保留");
  expect(cards[5]!.textContent).toContain("飞书");

  // shelved with reason
  expect(cards[6]!.getAttribute("data-status")).toBe("shelved");
  expect(cards[6]!.textContent).toContain("已暂不交付");
  expect(cards[6]!.textContent).toContain("理由：先补一条暗色模式验收");

  m.done();
});
