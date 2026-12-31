import { expect, test } from "bun:test";
import { isPresent, PRESENCE_IDLE_MS, resolveFeedTarget, titleWith, toastOf } from "./model.ts";

test("在场：聚焦 + 可见 + 10 分钟内真有人操作过才算（只看 focus 不够）", () => {
  const now = 1_000_000_000;
  expect(isPresent({ focused: true, hidden: false, lastInteractionAt: now - 1000, now })).toBe(true);
  expect(isPresent({ focused: true, hidden: false, lastInteractionAt: now - PRESENCE_IDLE_MS, now })).toBe(false);   // 窗口开着没人管
  expect(isPresent({ focused: false, hidden: false, lastInteractionAt: now, now })).toBe(false);
  expect(isPresent({ focused: true, hidden: true, lastInteractionAt: now, now })).toBe(false);
});

test("只有 kind=notify 才弹；站内目标解为 SPA 路由，外链只放行 http(s)", () => {
  expect(toastOf({ kind: "record", text: "x" }, 1)).toBeNull();
  expect(toastOf({ kind: "notify", text: "  " }, 1)).toBeNull();
  expect(toastOf({ kind: "notify", text: "PR 被合了", link: "javascript:alert(1)", source: "github", ts: "2026-11-04T10:00:00Z" }, 3)).toEqual({
    key: "2026-11-04T10:00:00Z#3",
    text: "PR 被合了",
    source: "github",
    url: "",
    target: null,
    ts: "2026-11-04T10:00:00Z",
  });
  const ext = toastOf({ kind: "notify", text: "x", link: "https://github.com/a/b/pull/1", id: "f1" }, 1);
  expect(ext?.url).toBe("https://github.com/a/b/pull/1");
  expect(ext?.target).toEqual({ kind: "external", href: "https://github.com/a/b/pull/1" });
});

test("resolveFeedTarget：支持 route / roomId / threadId / taskId / sessionId / 工作台链接 / ownward:// 与历史审批兜底", () => {
  // 1. 显式 route 优先
  expect(resolveFeedTarget({ route: "/?tab=work&item=as%3Au-7", taskId: "t-1" })).toMatchObject({
    kind: "internal",
    href: "?tab=work&item=as%3Au-7",
    route: { tab: "work", item: "as:u-7" },
  });
  // 2. 结构化 ID
  expect(resolveFeedTarget({ roomId: "rm-1", taskId: "t-1" })).toMatchObject({
    kind: "internal",
    href: "?tab=work&item=room%3Arm-1",
    route: { tab: "work", item: "room:rm-1" },
  });
  expect(resolveFeedTarget({ threadId: "u-card-3" })).toMatchObject({
    kind: "internal",
    href: "?tab=work&item=as%3Au-card-3",
    route: { tab: "work", item: "as:u-card-3" },
  });
  expect(resolveFeedTarget({ taskId: "20261207-ab12" })).toMatchObject({
    kind: "internal",
    href: "?tab=work&item=20261207-ab12",
    route: { tab: "work", item: "20261207-ab12" },
  });
  expect(resolveFeedTarget({ sessionId: "sess-9" })).toMatchObject({
    kind: "internal",
    href: "?tab=work&item=sess-9",
    route: { tab: "work", item: "sess-9" },
  });
  // 3. 本地回环或同源工作台 URL（即使当前在远程域名打开）均转 SPA 站内跳转，不再新开 localhost 窗口
  expect(resolveFeedTarget({ link: "http://localhost:4517/?tab=work&item=t-8&view=chat" }, "https://remote.example.com")).toMatchObject({
    kind: "internal",
    href: "?tab=work&item=t-8",
    route: { tab: "work", item: "t-8" },
  });
  expect(resolveFeedTarget({ link: "http://127.0.0.1:4517/?tab=tasks&session=t-legacy" }, "http://127.0.0.1:4517")).toMatchObject({
    kind: "internal",
    href: "?tab=work&item=t-legacy",
    route: { tab: "work", item: "t-legacy" },
  });
  // 4. ownward:// 深链
  expect(resolveFeedTarget({ link: "ownward://decision/20261207-ab12%3Areq-1" })).toMatchObject({
    kind: "internal",
    href: "?tab=work&item=20261207-ab12",
  });
  expect(resolveFeedTarget({ link: "ownward://assistant?threadId=u-5" })).toMatchObject({
    kind: "internal",
    href: "?tab=work&item=as%3Au-5",
  });
  expect(resolveFeedTarget({ link: "ownward://shares?id=abc123" })).toMatchObject({
    kind: "internal",
    href: "?tab=shares&id=abc123",
    route: { tab: "notes", libraryTab: "shares", shareId: "abc123" },
  });
  expect(resolveFeedTarget({ link: "ownward://library?tab=files" })).toMatchObject({
    kind: "internal",
    href: "?tab=files",
    route: { tab: "notes", libraryTab: "files" },
  });
  expect(resolveFeedTarget({ link: "/library?tab=files" })).toMatchObject({
    kind: "internal",
    href: "?tab=files",
    route: { tab: "notes", libraryTab: "files" },
  });
  expect(resolveFeedTarget({ link: "https://remote.example.com/next?tab=work&item=t-9" }, "https://remote.example.com")).toMatchObject({
    kind: "internal",
    href: "?tab=work&item=t-9",
    route: { tab: "work", item: "t-9" },
  });
  // 5. 历史 feed.jsonl 里的审批文本兜底，但不误把普通任务 [项目名] 当成 taskId
  expect(resolveFeedTarget({ text: "🔐 任务 [20261017-m3dy] 等待审批\n允许 rm" })).toMatchObject({
    kind: "internal",
    href: "?tab=work&item=20261017-m3dy",
  });
  expect(resolveFeedTarget({ text: "✅ 编码任务结束 [voice-bot] 修复巡检" })).toBeNull();
  // 6. 拒绝协议相对路径
  expect(resolveFeedTarget({ route: "//evil.example/?tab=work" })).toBeNull();
});

test("标题未读数：0 不带，超过 99 写 99+", () => {
  expect(titleWith("Ownward", 0)).toBe("Ownward");
  expect(titleWith("Ownward", 3)).toBe("(3) Ownward");
  expect(titleWith("Ownward", 120)).toBe("(99+) Ownward");
});
