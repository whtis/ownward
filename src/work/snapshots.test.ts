import { expect, test } from "bun:test";
import { WorkSnapshots } from "./snapshots.ts";

const projection = { items: [], columns: { "needs-you": 0, running: 0, done: 0 } };

test("时间戳相同或回拨时版本仍递增，命中缓存复用旧版本，重启换实例", async () => {
  let now = 1_800_000_000_000;
  const create = () => new WorkSnapshots(async () => projection, () => {}, () => now);
  const store = create();
  const a = await store.read();
  expect(await store.read()).toBe(a);
  const b = await store.read({ fresh: true });
  now -= 60000;
  const c = await store.read({ fresh: true });
  expect([a.revision, b.revision, c.revision]).toEqual([1, 2, 3]);
  expect(a.generatedAt < b.generatedAt && b.generatedAt < c.generatedAt).toBeTrue();
  expect(c.instanceId).toBe(a.instanceId);
  const d = await create().read();
  expect(d.instanceId).not.toBe(a.instanceId);
  expect(d.revision).toBe(1);
});

test("旧投影完成较晚不会倒写缓存、污染增量历史或覆盖首帧", async () => {
  const slow = Promise.withResolvers<typeof projection>();
  const seen: number[] = [];
  let calls = 0;
  const store = new WorkSnapshots(async () => ++calls === 1 ? slow.promise : projection, s => seen.push(s.revision));
  const old = store.read(), shared = store.read();
  const fresh = await store.read({ fresh: true });
  slow.resolve(projection);
  expect(await old).toBe(fresh);
  expect(await shared).toBe(fresh);
  expect(await store.read()).toBe(fresh);
  expect(seen).toEqual([2]);
  expect(calls).toBe(2);
});

test("失效前已开始的投影不能填回缓存，失败不占用后续刷新", async () => {
  const slow = Promise.withResolvers<typeof projection>();
  let calls = 0;
  const store = new WorkSnapshots(async () => {
    if (++calls === 1) return slow.promise;
    if (calls === 2) throw new Error("读取失败");
    return projection;
  }, () => {});
  const old = store.read();
  store.invalidate();
  await expect(store.read()).rejects.toThrow("读取失败");
  slow.resolve(projection);
  const fresh = await old;
  expect(fresh.revision).toBe(3);
  expect(await store.read()).toBe(fresh);
});
