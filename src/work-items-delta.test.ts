// 看板增量：diffWorkItems（纯函数）、GET /api/work/items?since= 的 workItemsDelta、SSE work 帧的 since
import { afterEach, expect, test } from "bun:test";
import type { WorkItem } from "./work-items.ts";

const card = (id: string, over: Partial<WorkItem> = {}): WorkItem => ({
  id, kind: "task", title: id, headline: id, who: { roleName: "", project: "p" }, column: "running", reason: "", pending: 0, nodes: [],
  conclusion: "", lastAt: 1_000, links: { sessionId: id }, seen: false, fresh: false, acts: ["open"], ...over,
});

afterEach(async () => { const W = await import("./work-items.ts"); W.resetWorkHistoryForTest(); W.setWorkBroadcaster(() => {}, () => false); W.resetWorkPublishForTest(); });

test("diffWorkItems：新出现 / 内容变了的卡按 next 顺序给出，消失的给 id；只动了 seen / pending / 列而 lastAt 没变也算变了", async () => {
  const { diffWorkItems, workItemFingerprints } = await import("./work-items.ts");
  const prev = [card("a"), card("b"), card("c"), card("d")];
  const next = [card("e"), card("a"), card("b", { seen: true }), card("c", { column: "needs-you", pending: 1 })];
  const d = diffWorkItems(prev, next);
  expect(d.changed.map((x) => x.id)).toEqual(["e", "b", "c"]);
  expect(d.removed).toEqual(["d"]);
  // 指纹表与整份卡等价
  expect(diffWorkItems(workItemFingerprints(prev), next)).toEqual(d);
  // 没变：空
  expect(diffWorkItems(next, next)).toEqual({ changed: [], removed: [] });
  // 从空到有 / 从有到空
  expect(diffWorkItems([], prev).changed.map((x) => x.id)).toEqual(["a", "b", "c", "d"]);
  expect(diffWorkItems(prev, []).removed).toEqual(["a", "b", "c", "d"]);
});

test("?since=：拿上一份的 generatedAt 回空增量；早于记录回 reset 整份；未来时间回空；不是时间回 null（接口 400）", async () => {
  const W = await import("./work-items.ts");
  W.resetWorkHistoryForTest();
  const snap = await W.workItemsSnapshot({ fresh: true });
  expect(snap.instanceId).toBeTruthy();
  expect(snap.revision).toBeGreaterThan(0);
  const same = await W.workItemsDelta(snap.generatedAt);
  expect(same).toMatchObject({ instanceId: snap.instanceId, revision: snap.revision });
  expect(same).toMatchObject({ items: [], removed: [], since: snap.generatedAt, reset: false, columns: snap.columns });
  const future = await W.workItemsDelta(new Date(Date.now() + 3_600_000).toISOString());
  expect(future).toMatchObject({ items: [], removed: [], reset: false });
  const old = await W.workItemsDelta("2000-01-01T00:00:00.000Z");
  expect(old?.reset).toBe(true);
  expect(old?.items.map((x) => x.id)).toEqual((await W.workItemsSnapshot()).items.map((x) => x.id));
  expect(old?.removed).toEqual([]);
  expect(await W.workItemsDelta("not-a-time")).toBeNull();
});

test("SSE work 帧带 since：首帧 null，之后是上一帧的 generatedAt；仍带整份 items", async () => {
  const W = await import("./work-items.ts");
  const sent: any[] = [];
  W.resetWorkPublishForTest();
  W.setWorkBroadcaster((p) => sent.push(p), () => true);
  await W.__workPublish();
  expect(sent.length).toBe(1);
  expect(sent[0].since).toBeNull();
  expect(Array.isArray(sent[0].items)).toBe(true);
  expect(sent[0].instanceId).toBeTruthy();
  expect(sent[0].revision).toBeGreaterThan(0);
  W.resetWorkPublishForTest({ keepFrameAt: true });   // 只清「上一帧签名」，让同样的内容再推一帧
  await W.__workPublish();
  expect(sent.length).toBe(2);
  expect(sent[1].since).toBe(sent[0].generatedAt);
  expect(sent[1].instanceId).toBe(sent[0].instanceId);
  expect(sent[1].revision).toBeGreaterThan(sent[0].revision);
  expect(sent[1].generatedAt).not.toBe(sent[0].generatedAt);
});


test("HTTP 全量、角色筛选、增量和重置使用同一份看板的版本", async () => {
  const { handleWorkbench } = await import("./workbench.ts");
  const read = async (query: string) => {
    const url = new URL("http://127.0.0.1/api/work/items" + query);
    const res = await handleWorkbench(new Request(url.href), url);
    expect(res?.status).toBe(200);
    return await res!.json() as import("./work-items.ts").WorkItemsPayload;
  };
  const snap = await read("");
  expect(snap.instanceId).toBeTruthy();
  expect(snap.revision).toBeGreaterThan(0);
  for (const q of ["?role=example", "?since=" + encodeURIComponent(snap.generatedAt), "?since=2000-01-01"]) {
    const body = await read(q);
    expect(body.instanceId).toBe(snap.instanceId);
    expect(body.revision).toBeGreaterThanOrEqual(snap.revision!);
    if (snap.generatedAt === body.generatedAt) expect(body.revision).toBe(snap.revision);
  }
});
