// 真实的 startLive / connectEvents，只有传输和退避定时器由测试控制。
import { expect, test } from "bun:test";
import { jsonRes, useDomHarness } from "../../test/dom-harness.ts";

const { routes, calls, sleep } = useDomHarness();
const board = (title: string, generatedAt: string, pending = 0) => ({
  items: [{ id: "task", title, pending }], pinned: [{ ref: title }], generatedAt,
});
const day = "2026-12-17T12:00:00Z";

test("推送到达后，旧 GET 的回包和错误不能回滚看板、置顶或过期状态", async () => {
  const { refreshWork, workItems, setWorkItems, workStale } = await import("./work.ts");
  const { pinned } = await import("./pinned.ts");
  for (const result of [board("old", "2026-12-16T12:00:00Z"), board("old", day), jsonRes({}, 503)]) {
    const pull = Promise.withResolvers<unknown>();
    routes["/api/work/items"] = () => pull.promise;
    const req = refreshWork();
    setWorkItems(board("new", day));
    pull.resolve(result);
    await req;
    expect(workItems.value?.items[0]?.title).toBe("new");
    expect(pinned.value[0]?.ref).toBe("new");
    expect(workStale.value).toBe("");
  }
  // 同一毫秒发出下一帧、daemon 校时回拨后再刷新也要生效。
  setWorkItems(board("newer", day));
  expect(workItems.value?.items[0]?.title).toBe("newer");
  routes["/api/work/items"] = board("adjusted", "2026-12-17T11:59:00Z");
  await refreshWork();
  expect(workItems.value?.items[0]?.title).toBe("adjusted");
});

let source: Stream;
class Stream {
  listeners = new Map<string, (ev: { data: string }) => void>();
  onerror!: () => void;
  constructor() { source = this; }
  addEventListener(name: string, fn: (ev: { data: string }) => void) { this.listeners.set(name, fn); }
  close() {}
  emit(name: string, payload: unknown = {}) { this.listeners.get(name)!({ data: JSON.stringify(payload) }); }
  reconnect() {
    const real = globalThis.setTimeout;
    let retry!: () => void;
    try {
      globalThis.setTimeout = ((fn: () => void) => { retry = fn; return 1; }) as typeof setTimeout;
      this.onerror();
    } finally { globalThis.setTimeout = real; }
    retry();
    source.emit("open");
  }
}

test("重连补齐同数量换单的审批、任务与通知，首屏和补拉都保留并发推送", async () => {
  const { startLive, daemonState, tasks, feed, onFeedEntry } = await import("../state.ts");
  const { pendingDecisions, refreshPending } = await import("./decisions.ts");
  const old = globalThis.EventSource;
  const notified: string[] = [];
  const off = onFeedEntry((f) => notified.push(f.text!));
  const count = (path: string) => calls.filter((c) => c.path === path).length;
  const row = (text: string) => ({ ts: day, text, kind: "notify", source: "system" });
  const pending = "/api/decisions", streamBoard = board("task", day, 1);
  const lateState = Promise.withResolvers<unknown>();
  const lateFeed = Promise.withResolvers<unknown>();
  routes["/api/state"] = () => lateState.promise;
  routes["/api/tasks"] = [{ id: "old" }];
  routes["/api/work/items"] = streamBoard;
  routes["/api/feed"] = () => lateFeed.promise;
  routes[pending] = [{ id: "task:A", state: "pending" }];
  try {
    globalThis.EventSource = Stream as unknown as typeof EventSource;
    calls.length = 0;
    startLive();
    source.emit("open");
    source.emit("state", { pid: 2 });
    source.emit("work", streamBoard);
    source.emit("feed", row("first"));
    lateState.resolve({ pid: 1 });
    lateFeed.resolve([row("old")]);
    await sleep(0);
    expect(count("/api/tasks")).toBe(1);
    expect(count(pending)).toBe(1);
    expect(pendingDecisions.value[0]?.id).toBe("task:A");
    const lagging = Promise.withResolvers<unknown>();
    routes[pending] = () => lagging.promise;
    const previous = refreshPending();
    await sleep(0);
    routes[pending] = [{ id: "task:B", state: "pending" }];
    routes["/api/tasks"] = [{ id: "new" }];
    routes["/api/feed"] = [row("first"), row("missed"), row("live")];
    const retiredStream = source;
    source.reconnect();
    retiredStream.emit("work", board("old stream", day));
    retiredStream.emit("feed", row("stale feed"));
    retiredStream.onerror();
    source.emit("open"); // 重复 open 不重复补拉
    source.emit("work", streamBoard);
    source.emit("feed", row("live"));
    source.emit("feed", row("newer"));
    await sleep(0);
    expect(pendingDecisions.value[0]?.id).toBe("task:B");
    lagging.resolve([{ id: "task:A", state: "pending" }]);
    await previous;
    expect(pendingDecisions.value[0]?.id).toBe("task:B");
    expect(count(pending)).toBe(3);
    expect(tasks.value[0]?.id).toBe("new");
    expect(daemonState.value?.pid).toBe(2);
    expect(feed.value.map((f) => f.text)).toEqual(["newer", "live", "missed", "first", "old"]);
    expect(notified).toEqual(["first", "live", "newer"]);
    source.reconnect();
    source.emit("tasks", [{ id: "pushed" }]);
    await sleep(0);
    expect(tasks.value[0]?.id).toBe("pushed");
    expect(count("/api/tasks")).toBe(3);
    expect(count("/api/feed")).toBe(3);
    const { workItems, setWorkItems, refreshWork, workStale } = await import("./work.ts");
    const frame = (instanceId: string, revision: number) => ({ ...board(instanceId, day), instanceId, revision });
    // HTTP 已发现新实例，旧流才首次发来另一代帧。重连后当前实例不能永久被屏蔽。
    setWorkItems(frame("new-daemon", 1));
    source.emit("work", frame("old-daemon", 111));
    source.reconnect();
    source.emit("work", frame("new-daemon", 2));
    expect(workItems.value?.revision).toBe(2);
    source.reconnect();
    source.emit("work", frame("new-daemon", 1));
    expect(workItems.value?.revision).toBe(2);
    const error = Promise.withResolvers<unknown>();
    routes["/api/work/items"] = () => error.promise;
    const get = refreshWork();
    source.emit("work", frame("new-daemon", 2));
    error.resolve(jsonRes({}, 503));
    await get;
    expect(workStale.value).toBe("");
    const late = Promise.withResolvers<unknown>();
    routes["/api/work/items"] = () => late.promise;
    const oldGet = refreshWork();
    source.reconnect();
    source.emit("work", { ...board("rollback", day), since: null });
    late.resolve(frame("new-daemon", 3));
    await oldGet;
    expect(workItems.value?.items[0].title).toBe("rollback");
  } finally {
    off();
    globalThis.EventSource = old;
  }
});

test("同代按版本取新，旧代重放和晚到的上一代 GET 都不能改动看板或置顶", async () => {
  const { refreshWork, workItems, setWorkItems } = await import("./work.ts");
  const { pinned } = await import("./pinned.ts");
  const snap = (instanceId: string, revision: number, name: string) => ({ ...board(name, day), instanceId, revision });
  const active = (name: string) => {
    expect(workItems.value?.items[0].title).toBe(name);
    expect(pinned.value[0].ref).toBe(name);
  };
  setWorkItems(snap("a", 10, "A"));
  setWorkItems(snap("a", 9, "old"));
  setWorkItems(snap("a", 10, "duplicate"));
  active("A");
  const response = Promise.withResolvers<unknown>();
  routes["/api/work/items"] = () => response.promise;
  const get = refreshWork();
  setWorkItems(snap("a", 11, "intermediate"));
  response.resolve(snap("a", 12, "latest"));
  await get;
  active("latest");
  const late = Promise.withResolvers<unknown>();
  routes["/api/work/items"] = () => late.promise;
  const old = refreshWork();
  setWorkItems(snap("b", 1, "restart"));
  late.resolve(snap("a", 99, "old daemon"));
  await old;
  setWorkItems(snap("a", 100, "replay"));
  setWorkItems(snap("b", 0, "invalid"));
  setWorkItems({ ...board("partial", day), instanceId: "c" });
  setWorkItems(board("legacy replay", day));
  active("restart");
  const aux = Promise.withResolvers<unknown>();
  routes["/api/sessions/pinned"] = () => aux.promise;
  const pins = (await import("../work/task-actions.ts")).loadListAux(true);
  setWorkItems(snap("b", 2, "fresh"));
  aux.resolve({ pinned: [{ ref: "late pins" }] });
  await pins;
  active("fresh");
});

test("三端共用的 HTTP 与 SSE 样例即使生成时间相同也能判定先后", async () => {
  const { refreshWork, workItems, setWorkItems, workStale } = await import("./work.ts");
  const http = await Bun.file(import.meta.dir + "/../../../test/contract/payloads/work_items.json").json();
  const { work } = await Bun.file(import.meta.dir + "/../../../test/contract/payloads/sse.json").json();
  expect(http.instanceId).toBe("daemon-fixture-a");
  expect(http.revision).toBe(42);
  expect(work.revision).toBe(43);
  setWorkItems(http);
  setWorkItems(work);
  setWorkItems(http);
  expect(workItems.value).toBe(work);
  workItems.value = { ...work, items: [] };
  workStale.value = "重试中";
  routes["/api/work/items"] = { ...work, items: [] };
  await refreshWork();
  expect(workStale.value).toBe("");
  expect(workItems.value).toBe(work);
});
